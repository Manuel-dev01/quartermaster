// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Vm } from "forge-std/Vm.sol";
import { Delegation, Caveat, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { QMBase } from "../utils/QMBase.sol";
import { BreakerRegistry } from "../../src/breaker/BreakerRegistry.sol";
import { PurposeTagEnforcer } from "../../src/enforcers/PurposeTagEnforcer.sol";

contract EnforcersTest is QMBase {
    uint256 internal growthKey;
    address internal growth;
    uint256 internal researchKey;
    address internal research;
    address internal facilitator;
    address internal vendor;
    address internal vendor2;
    address internal attacker;

    function setUp() public {
        _deployStack();
        (growth, growthKey) = makeAddrAndKey("growth");
        (research, researchKey) = makeAddrAndKey("research");
        facilitator = makeAddr("facilitator");
        vendor = makeAddr("marketdata-wallet");
        vendor2 = makeAddr("webresearch-wallet");
        attacker = makeAddr("0xBAD");
        token.mint(address(treasury), 100e6);
        _registerVendor(1, vendor, 92, 5);
        _registerVendor(2, vendor2, 88, 3);
    }

    // ================================================================ CircuitBreaker

    function _growthResearch() internal view returns (Delegation memory root, Delegation memory gr) {
        root = _rootGrant(growth, 50e6, block.timestamp + 30 days, Caveat(address(0), "", ""), 1);
        gr = _redelegate(growthKey, root, research, 5e6, block.timestamp + 1 days, 2);
    }

    function test_breaker_baseline_pays() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        _redeem(research, _chain(gr, root), vendor, 1e6);
        assertEq(token.balanceOf(vendor), 1e6);
    }

    function test_breaker_tripDelegation_blocksOnlyThatBranch() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        bytes32 grHash = _hash(gr);
        vm.prank(guardian);
        breakers.tripDelegation(address(treasury), grHash, "watchtower: 3 denied payments in 60s");
        vm.expectRevert(bytes("CircuitBreakerEnforcer:delegation-tripped"));
        _redeem(research, _chain(gr, root), vendor, 1e6);
        // Growth itself still spends.
        _redeem(growth, _chain(root), vendor, 1e6);
        assertEq(token.balanceOf(vendor), 1e6);
    }

    function test_breaker_quarantineRedeemer_blocksAtRoot() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        vm.prank(guardian);
        breakers.quarantineAgent(address(treasury), research, "injection detected");
        vm.expectRevert(bytes("CircuitBreakerEnforcer:redeemer-quarantined"));
        _redeem(research, _chain(gr, root), vendor, 1e6);
    }

    function test_breaker_quarantineMidAgent_blocksItsSubtree() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        vm.prank(guardian);
        breakers.quarantineAgent(address(treasury), growth, "compromised");
        // gr's delegator is growth → quarantined (and growth's own use is blocked as redeemer)
        vm.expectRevert(bytes("CircuitBreakerEnforcer:delegator-quarantined"));
        _redeem(research, _chain(gr, root), vendor, 1e6);
        vm.expectRevert(bytes("CircuitBreakerEnforcer:redeemer-quarantined"));
        _redeem(growth, _chain(root), vendor, 1e6);
    }

    function test_breaker_tripRealm_blocksEverything_andOnlyRealmResets() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        vm.prank(guardian);
        breakers.tripRealm(address(treasury), "panic button");
        vm.expectRevert(bytes("CircuitBreakerEnforcer:realm-tripped"));
        _redeem(research, _chain(gr, root), vendor, 1e6);
        vm.expectRevert(bytes("CircuitBreakerEnforcer:realm-tripped"));
        _redeem(growth, _chain(root), vendor, 1e6);

        // A guardian can stop but not resume: resetRealm only clears the caller's own realm.
        vm.prank(guardian);
        breakers.resetRealm();
        assertTrue(breakers.isRealmTripped(address(treasury)));

        vm.prank(cfo);
        treasury.rootCall(address(breakers), 0, abi.encodeCall(BreakerRegistry.resetRealm, ()));
        _redeem(research, _chain(gr, root), vendor, 1e6);
        assertEq(token.balanceOf(vendor), 1e6);
    }

    function testFuzz_breaker_onlyGuardianOrRealmCanTrip(address caller, bytes32 h) public {
        vm.assume(caller != guardian && caller != address(treasury));
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(BreakerRegistry.NotGuardian.selector, address(treasury), caller));
        breakers.tripDelegation(address(treasury), h, "x");
    }

    function test_breaker_revokedGuardianLosesPower() public {
        vm.prank(cfo);
        treasury.rootCall(address(breakers), 0, abi.encodeCall(BreakerRegistry.setGuardian, (guardian, false)));
        vm.prank(guardian);
        vm.expectRevert();
        breakers.tripRealm(address(treasury), "x");
    }

    // ================================================================ PurposeTag

    function _singleUse(Delegation memory parent, uint256 parentKey, bytes32 invoice, uint256 amount)
        internal
        view
        returns (Delegation memory d)
    {
        Caveat[] memory c = new Caveat[](5);
        c[0] = _cCap(amount);
        c[1] = _cRedeemer(facilitator);
        c[2] = _cLimitedCalls(1);
        c[3] = _cPurpose(invoice);
        c[4] = _cBreaker();
        d = Delegation(facilitator, parent.delegate, _hash(parent), c, uint256(invoice), "");
        d = _sign(parentKey, d);
    }

    function test_purpose_boundInvoice_singleUsePayment() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        bytes32 invoice = keccak256("x402:marketdata:report-2026-q4");
        Delegation memory pay = _singleUse(gr, researchKey, invoice, 1e6); // cap 1, pays 0.25: not the limiter
        Delegation[] memory chain = _withArgs(_chain(pay, gr, root), "", invoice);

        vm.recordLogs();
        _redeem(facilitator, chain, vendor, 0.25e6);
        assertEq(token.balanceOf(vendor), 0.25e6);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool tagged;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == PurposeTagEnforcer.PurposeTagged.selector) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), address(dm), "keyed by the manager");
                assertEq(logs[i].topics[3], invoice);
                tagged = true;
            }
        }
        assertTrue(tagged, "no PurposeTagged event");

        // Single use: the second redemption fails at LimitedCalls.
        vm.expectRevert(bytes("LimitedCallsEnforcer:limit-exceeded"));
        _redeem(facilitator, chain, vendor, 0.25e6);
    }

    function test_purpose_wrongOrMissingPurposeReverts() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        bytes32 invoice = keccak256("invoice-7");
        Delegation memory pay = _singleUse(gr, researchKey, invoice, 1e6);
        vm.expectRevert(bytes("PurposeTagEnforcer:purpose-mismatch"));
        _redeem(facilitator, _withArgs(_chain(pay, gr, root), "", keccak256("invoice-8")), vendor, 1e6);
        vm.expectRevert(bytes("PurposeTagEnforcer:missing-purpose"));
        _redeem(facilitator, _withArgs(_chain(pay, gr, root), "", bytes32(0)), vendor, 1e6);
    }

    function test_purpose_singleUseCannotBeRedeemedByAnyoneElse() public {
        (Delegation memory root, Delegation memory gr) = _growthResearch();
        bytes32 invoice = keccak256("invoice-9");
        Delegation memory pay = _singleUse(gr, researchKey, invoice, 1e6);
        vm.expectRevert(); // InvalidDelegate: attacker isn't the leaf delegate
        _redeem(attacker, _withArgs(_chain(pay, gr, root), "", invoice), attacker, 1e6);
    }

    // ================================================================ VerifiedPayee: ERC-8004 mode

    function _payeeRoot(uint8 minScore) internal view returns (Delegation memory) {
        return _rootGrant(growth, 50e6, block.timestamp + 30 days, _cVerifiedPayeeERC8004(minScore), 11);
    }

    function test_payee8004_verifiedVendorPaid() public {
        Delegation memory root = _payeeRoot(80);
        _redeem(growth, _withArgs(_chain(root), abi.encode(uint256(1)), bytes32(0)), vendor, 2e6);
        assertEq(token.balanceOf(vendor), 2e6);
    }

    function test_payee8004_lookalikeOrAttackerRefused() public {
        Delegation memory root = _payeeRoot(80);
        // The injected payee, even when the redeemer claims a real agent id.
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-verified"));
        _redeem(growth, _withArgs(_chain(root), abi.encode(uint256(1)), bytes32(0)), attacker, 2e6);
        // An agent that doesn't exist.
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-verified"));
        _redeem(growth, _withArgs(_chain(root), abi.encode(uint256(999)), bytes32(0)), attacker, 2e6);
    }

    function test_payee8004_reputationBelowBarRefused() public {
        Delegation memory root = _payeeRoot(90); // vendor2 has 88
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-verified"));
        _redeem(growth, _withArgs(_chain(root), abi.encode(uint256(2)), bytes32(0)), vendor2, 1e6);
    }

    function test_payee8004_walletRotationTakesEffectImmediately() public {
        Delegation memory root = _payeeRoot(80);
        // Agent 1's wallet is moved (or cleared on NFT transfer): the old wallet stops being payable at once,
        // without waiting for a refresh.
        identity.set(1, makeAddr("new-owner"), address(0));
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-verified"));
        _redeem(growth, _withArgs(_chain(root), abi.encode(uint256(1)), bytes32(0)), vendor, 1e6);
    }

    function test_payee8004_staleScoreRefusedWhenMaxAgeSet() public {
        Caveat memory rule = Caveat(
            address(verifiedPayee), abi.encode(uint8(1), address(payees), bytes32(0), uint8(80), uint64(1), uint40(1 days)), ""
        );
        Delegation memory root = _rootGrant(growth, 50e6, block.timestamp + 30 days, rule, 12);
        vm.warp(block.timestamp + 2 days);
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-verified"));
        _redeem(growth, _withArgs(_chain(root), abi.encode(uint256(1)), bytes32(0)), vendor, 1e6);
        payees.refresh(1); // anyone can refresh
        _redeem(growth, _withArgs(_chain(root), abi.encode(uint256(1)), bytes32(0)), vendor, 1e6);
    }

    function testFuzz_payee8004_unverifiedNeverPaid(address payee, uint256 agentId) public {
        vm.assume(payee != vendor && payee != vendor2);
        Delegation memory root = _payeeRoot(0);
        assertFalse(
            _tryRedeem(growth, _withArgs(_chain(root), abi.encode(agentId), bytes32(0)), payee, 1), "unverified payee paid"
        );
    }

    // ================================================================ VerifiedPayee: Merkle mode

    function test_payeeMerkle_allowlistOnly() public {
        bytes32 root_ = _root2(vendor, vendor2);
        Delegation memory root = _rootGrant(growth, 50e6, block.timestamp + 30 days, _cVerifiedPayeeMerkle(root_), 21);
        _redeem(growth, _withArgs(_chain(root), _proof(_leaf(vendor2)), bytes32(0)), vendor, 1e6);
        _redeem(growth, _withArgs(_chain(root), _proof(_leaf(vendor)), bytes32(0)), vendor2, 1e6);
        assertEq(token.balanceOf(vendor) + token.balanceOf(vendor2), 2e6);
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-allowlisted"));
        _redeem(growth, _withArgs(_chain(root), _proof(_leaf(vendor)), bytes32(0)), attacker, 1e6);
    }

    function testFuzz_payeeMerkle_nonMemberNeverPaid(address payee, bytes32 sibling) public {
        vm.assume(payee != vendor && payee != vendor2);
        Delegation memory root =
            _rootGrant(growth, 50e6, block.timestamp + 30 days, _cVerifiedPayeeMerkle(_root2(vendor, vendor2)), 22);
        assertFalse(_tryRedeem(growth, _withArgs(_chain(root), _proof(sibling), bytes32(0)), payee, 1));
    }

    function test_payee_nonTransferCallRefused() public {
        Delegation memory root = _payeeRoot(0);
        Delegation[] memory chain = _withArgs(_chain(root), abi.encode(uint256(1)), bytes32(0));
        // drop AllowedMethods so the payee enforcer itself is what refuses
        Caveat[] memory c = new Caveat[](chain[0].caveats.length);
        uint256 k;
        for (uint256 i; i < chain[0].caveats.length; ++i) {
            address e = chain[0].caveats[i].enforcer;
            if (e != address(allowedMethods) && e != address(transferAmount)) c[k++] = chain[0].caveats[i];
        }
        assembly {
            mstore(c, k)
        }
        Delegation memory d = Delegation(growth, address(treasury), ROOT_AUTHORITY, c, 31, "");
        d = _sign(cfoKey, d);
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(_chain(d));
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodePacked(address(token), uint256(0), abi.encodeWithSignature("approve(address,uint256)", attacker, 1e6));
        vm.prank(growth);
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:not-a-transfer"));
        dm.redeemDelegations(ctx, new ModeCode[](1), calls);
    }

    // ================================================================ VerifiedPayeeRegistry

    function test_registry_normalisesScores() public {
        identity.set(5, makeAddr("o5"), makeAddr("w5"));
        reputation.set(5, 4, -20, 0);
        assertEq(payees.refresh(5), 0, "negative clips to 0");
        reputation.set(5, 4, 9_150, 2); // 91.50
        assertEq(payees.refresh(5), 91);
        reputation.set(5, 4, 150, 0);
        assertEq(payees.refresh(5), 100, "clips to 100");
    }

    function test_registry_minCountAndUnknownAgent() public view {
        assertFalse(payees.isVerified(vendor2, 2, 80, 4, 0), "only 3 reviews");
        assertTrue(payees.isVerified(vendor2, 2, 80, 3, 0));
        assertFalse(payees.isVerified(vendor, 77, 0, 0, 0), "never refreshed");
        assertFalse(payees.isVerified(address(0), 1, 0, 0, 0));
    }

    function test_registry_onlyCuratorSetsReviewers() public {
        address[] memory r = new address[](1);
        r[0] = attacker;
        vm.prank(attacker);
        vm.expectRevert();
        payees.setReviewers(r, "quality");
    }
}
