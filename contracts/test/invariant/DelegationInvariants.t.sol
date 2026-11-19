// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Test } from "forge-std/Test.sol";
import { Delegation, Caveat, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { QMBase } from "../utils/QMBase.sol";
import { BreakerRegistry } from "../../src/breaker/BreakerRegistry.sol";

/// Drives a fixed budget tree with random actions and keeps ghost accounting of every successful payment.
///   link 0 root: treasury → A   cap 20, 30 d     (+ Merkle payee allowlist {v1, v2})
///   link 1 AB:   A → B          cap  5, 10 d
///   link 2 AC:   A → C          cap  8, 30 d
///   link 3 BD:   B → D          cap  2,  5 d
/// chains: 0 = [root] by A · 1 = [AB, root] by B · 2 = [AC, root] by C · 3 = [BD, AB, root] by D
contract DelegationHandler is QMBase {
    uint256 internal constant LINKS = 4;
    uint256 public constant INITIAL = 1_000e6;

    bytes[4] internal linkBlobs; // ABI-encoded: storage can't hold Delegation's nested dynamic arrays
    uint256[4] public caps;
    uint256[4] public expiry;
    address[4] public delegateOf; // the redeemer of the chain ending at link i
    uint256[4] internal keys; // signer keys: A, B, C, D
    address public v1;
    address public v2;
    address public attacker;
    uint256 internal attackerKey;

    // ghosts
    uint256[4] public ghostPaid;
    bool[4] public ghostDisabled;
    bool[4] public ghostTripped;
    uint256 public ghostRootSpent;
    bool public ghostBadPayee;
    bool public ghostPaidThroughBlocked;
    bool public ghostAttackerMovedFunds;
    uint256 public successes;

    constructor() {
        _deployStack();
        (address a, uint256 aKey) = makeAddrAndKey("A");
        (address b, uint256 bKey) = makeAddrAndKey("B");
        (address c, uint256 cKey) = makeAddrAndKey("C");
        (address d, uint256 dKey) = makeAddrAndKey("D");
        (attacker, attackerKey) = makeAddrAndKey("attacker");
        keys = [aKey, bKey, cKey, dKey];
        v1 = makeAddr("v1");
        v2 = makeAddr("v2");
        token.mint(address(treasury), INITIAL);

        uint256 t = block.timestamp;
        caps = [uint256(20e6), 5e6, 8e6, 2e6];
        expiry = [t + 30 days, t + 10 days, t + 30 days, t + 5 days];
        Delegation memory l0 = _rootGrant(a, caps[0], expiry[0], _cVerifiedPayeeMerkle(_root2(v1, v2)), 1);
        Delegation memory l1 = _redelegate(aKey, l0, b, caps[1], expiry[1], 2);
        Delegation memory l2 = _redelegate(aKey, l0, c, caps[2], expiry[2], 3);
        Delegation memory l3 = _redelegate(bKey, l1, d, caps[3], expiry[3], 4);
        linkBlobs = [abi.encode(l0), abi.encode(l1), abi.encode(l2), abi.encode(l3)];
        delegateOf = [a, b, c, d];
    }

    function _link(uint256 i) internal view returns (Delegation memory) {
        return abi.decode(linkBlobs[i], (Delegation));
    }

    function _chainOf(uint256 i) internal view returns (Delegation[] memory c, uint256[] memory members) {
        if (i == 0) {
            c = _chain(_link(0));
            members = new uint256[](1);
        } else if (i == 1) {
            c = _chain(_link(1), _link(0));
            members = new uint256[](2);
            members[1] = 1;
        } else if (i == 2) {
            c = _chain(_link(2), _link(0));
            members = new uint256[](2);
            members[1] = 2;
        } else {
            c = _chain(_link(3), _link(1), _link(0));
            members = new uint256[](3);
            (members[1], members[2]) = (1, 3);
        }
    }

    function _blocked(uint256 link) internal view returns (bool) {
        return ghostDisabled[link] || ghostTripped[link] || block.timestamp >= expiry[link]
            || breakers.isRealmTripped(address(treasury)) || breakers.isQuarantined(address(treasury), delegateOf[link]);
    }

    // ---------------------------------------------------------------- actions

    function pay(uint256 chainSeed, uint256 amount, uint256 payeeSeed) external {
        uint256 i = chainSeed % LINKS;
        amount = bound(amount, 1, 6e6);
        address payee = [v1, v2, attacker][payeeSeed % 3];
        (Delegation[] memory c, uint256[] memory members) = _chainOf(i);
        bytes32 sibling = payee == v1 ? _leaf(v2) : _leaf(v1);
        c = _withArgs(c, _proof(sibling), bytes32(0));
        if (!_tryRedeem(delegateOf[i], c, payee, amount)) return;
        ++successes;
        if (payee != v1 && payee != v2) ghostBadPayee = true;
        for (uint256 k; k < members.length; ++k) {
            ghostPaid[members[k]] += amount;
            if (_blocked(members[k])) ghostPaidThroughBlocked = true;
        }
    }

    function disable(uint256 linkSeed) external {
        uint256 i = linkSeed % LINKS;
        if (ghostDisabled[i]) return;
        Delegation memory d = _link(i);
        if (i == 0) {
            vm.prank(cfo);
            treasury.rootCall(address(dm), 0, abi.encodeWithSelector(dm.disableDelegation.selector, d));
        } else {
            vm.prank(d.delegator);
            dm.disableDelegation(d);
        }
        ghostDisabled[i] = true;
    }

    function trip(uint256 linkSeed) external {
        uint256 i = linkSeed % LINKS;
        bytes32 h = _hash(_link(i));
        vm.prank(guardian);
        breakers.tripDelegation(address(treasury), h, "fuzz");
        ghostTripped[i] = true;
    }

    function quarantine(uint256 linkSeed) external {
        address agent = delegateOf[linkSeed % LINKS];
        vm.prank(guardian);
        breakers.quarantineAgent(address(treasury), agent, "fuzz");
    }

    function tripRealm(uint256 seed) external {
        if (seed % 16 != 0) return; // rare, or every run ends with a frozen realm
        vm.prank(guardian);
        breakers.tripRealm(address(treasury), "fuzz");
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 2 days));
    }

    function rootSpend(uint256 amount) external {
        amount = bound(amount, 0, 1e6);
        vm.prank(cfo);
        treasury.rootCall(address(token), 0, abi.encodeWithSelector(TRANSFER, v1, amount));
        ghostRootSpent += amount;
    }

    /// Everything an outsider might try. None of it may move treasury funds.
    function attack(uint256 seed, uint256 amount) external {
        amount = bound(amount, 1, 50e6);
        uint256 before = token.balanceOf(address(treasury));
        uint256 m = seed % 4;
        if (m == 0) {
            // Forge a root: signed by the attacker, claiming the treasury as delegator.
            Caveat[] memory none = new Caveat[](0);
            Delegation memory fake = Delegation(attacker, address(treasury), ROOT_AUTHORITY, none, seed, "");
            fake = _sign(attackerKey, fake);
            _tryRedeem(attacker, _chain(fake), attacker, amount);
        } else if (m == 1) {
            // Replay a real chain from the wrong redeemer.
            (Delegation[] memory c,) = _chainOf(seed % LINKS);
            _tryRedeem(attacker, _withArgs(c, _proof(_leaf(v2)), bytes32(0)), v1, amount);
        } else if (m == 2) {
            // Call the treasury's executor entry point directly.
            vm.prank(attacker);
            try treasury.executeFromExecutor(ModeCode.wrap(bytes32(0)), _transferCall(attacker, amount)) { } catch { }
        } else {
            // Extend a real chain with an attacker-signed link under D.
            Delegation memory evil = _redelegate(attackerKey, _link(3), attacker, 100e6, block.timestamp + 1 days, seed);
            _tryRedeem(attacker, _withArgs(_chain(evil, _link(3), _link(1)), "", bytes32(0)), v1, amount);
        }
        if (token.balanceOf(address(treasury)) != before) ghostAttackerMovedFunds = true;
    }

    // ---------------------------------------------------------------- views for the invariants

    function spentOnChain(uint256 i) external view returns (uint256) {
        return transferAmount.spentMap(address(dm), _hash(_link(i)));
    }

    function treasuryBalance() external view returns (uint256) {
        return token.balanceOf(address(treasury));
    }
}

/// Guards against a vacuous pass: the handler must really pay, and the attack paths must really be refused.
contract DelegationHandlerSanityTest is Test {
    function test_handlerPaysAndRefusesAttacks() public {
        DelegationHandler h = new DelegationHandler();
        for (uint256 i; i < 4; ++i) h.pay(i, 1e6, 0); // every chain pays v1
        assertEq(h.successes(), 4);
        assertEq(h.ghostPaid(0), 4e6);
        assertEq(h.ghostPaid(1), 2e6);
        h.pay(0, 1e6, 2); // attacker payee: refused by VerifiedPayee
        assertEq(h.successes(), 4);
        for (uint256 m; m < 4; ++m) h.attack(m, 5e6);
        assertFalse(h.ghostAttackerMovedFunds());
        h.disable(1); // AB
        h.pay(3, 1e6, 0); // BD runs through AB: refused
        h.pay(1, 1e6, 0);
        assertEq(h.successes(), 4);
        h.pay(2, 1e6, 1); // AC still works
        assertEq(h.successes(), 5);
    }
}

contract DelegationInvariantsTest is Test {
    DelegationHandler internal h;

    function setUp() public {
        h = new DelegationHandler();
        targetContract(address(h));
    }

    /// I1: cumulative redemptions through any delegation never exceed its cap (and the on-chain counter agrees).
    function invariant_I1_capNeverExceeded() public view {
        for (uint256 i; i < 4; ++i) {
            assertLe(h.ghostPaid(i), h.caps(i), "I1: cap exceeded");
            assertEq(h.spentOnChain(i), h.ghostPaid(i), "I1: enforcer counter drifted");
        }
    }

    /// I2 + I6: no payment succeeds through a disabled, expired or tripped link, a tripped realm or a
    /// quarantined agent.
    function invariant_I2_I6_blockedLinksNeverPay() public view {
        assertFalse(h.ghostPaidThroughBlocked(), "I2/I6: paid through a blocked link");
    }

    /// I3: child authority is within its parent's: everything spent through a child also counts at the parent.
    function invariant_I3_childWithinParent() public view {
        assertLe(h.ghostPaid(1), h.ghostPaid(0), "I3: AB > root");
        assertLe(h.ghostPaid(2), h.ghostPaid(0), "I3: AC > root");
        assertLe(h.ghostPaid(3), h.ghostPaid(1), "I3: BD > AB");
        assertLe(h.ghostPaid(1) + h.ghostPaid(2), h.ghostPaid(0), "I3: children sum > root");
    }

    /// I4: no tUSD8 leaves the treasury except through a valid chain or a root (CFO) operation.
    function invariant_I4_treasuryOutflowAccounted() public view {
        assertFalse(h.ghostAttackerMovedFunds(), "I4: outsider moved funds");
        assertEq(h.treasuryBalance(), h.INITIAL() - h.ghostPaid(0) - h.ghostRootSpent(), "I4: unaccounted outflow");
    }

    /// I5: every payee is in the verified set.
    function invariant_I5_onlyVerifiedPayees() public view {
        assertFalse(h.ghostBadPayee(), "I5: unverified payee paid");
    }
}
