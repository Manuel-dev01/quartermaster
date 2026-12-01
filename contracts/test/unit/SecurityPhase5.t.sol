// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Test } from "forge-std/Test.sol";
import { Delegation, Caveat } from "@metamask/delegation-framework/utils/Types.sol";
import { QMBase } from "../utils/QMBase.sol";
import { EngagementEscrow } from "../../src/escrow/EngagementEscrow.sol";
import { IERC8004Validation } from "../../src/interfaces/IERC8004.sol";
import { MockFiatToken, MockValidation } from "../utils/Mocks.sol";

/// Phase 5 security pass (docs/security/slither-phase5.md). Each test pins one finding or one threat-model claim.
contract SecurityPhase5DelegationTest is QMBase {
    uint256 internal growthKey;
    address internal growth;
    address internal vendor;
    address internal attacker;
    uint256 internal attackerKey;

    function setUp() public {
        _deployStack();
        (growth, growthKey) = makeAddrAndKey("growth");
        (attacker, attackerKey) = makeAddrAndKey("attacker");
        vendor = makeAddr("marketdata-wallet");
        token.mint(address(treasury), 100e6);
        _registerVendor(1, vendor, 92, 5);
    }

    /// A redelegation that a compromised key signs by itself, skipping the signer's policy: just a huge cap.
    /// No breaker caveat, no expiry.
    function _breakerless(uint256 key, Delegation memory parent, address delegate) internal view returns (Delegation memory d) {
        Caveat[] memory c = new Caveat[](1);
        c[0] = _cCap(1_000e6);
        d = Delegation(delegate, parent.delegate, _hash(parent), c, 77, "");
        d = _sign(key, d);
    }

    /// QM-02 (threat model, "compromised agent key"): quarantine is evaluated only by breaker caveats that sit on
    /// links the quarantined agent *delegated*. A stolen key can sign a breaker-less link of its own, so
    /// `quarantineAgent(growth)` does not stop the new branch. What does stop it: tripping (or disabling) the
    /// honest link that granted the key its authority, because that link's caveats run on every chain through it.
    /// The stolen key also stays inside the root's cap and payee rule (I1, I3, I5).
    function test_QM02_compromisedKey_quarantineBypassed_tripParentLinkStops() public {
        Delegation memory root = _rootGrant(growth, 5e6, block.timestamp + 30 days, _cVerifiedPayeeERC8004(80), 1);
        Delegation memory evil = _breakerless(growthKey, root, attacker);
        bytes memory agentArgs = abi.encode(uint256(1));

        vm.prank(guardian);
        breakers.quarantineAgent(address(treasury), growth, "compromised");
        // Growth's own spending is stopped (redeemer quarantine on the root) ...
        vm.expectRevert(bytes("CircuitBreakerEnforcer:redeemer-quarantined"));
        _redeem(growth, _withArgs(_chain(root), agentArgs, bytes32(0)), vendor, 1e6);
        // ... but a breaker-less branch it signed itself still pays a verified payee.
        _redeem(attacker, _withArgs(_chain(evil, root), agentArgs, bytes32(0)), vendor, 1e6);
        assertEq(token.balanceOf(vendor), 1e6);

        // Bounded: never to an unverified payee (I5), never past the root's cap (I1/I3).
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-verified"));
        _redeem(attacker, _withArgs(_chain(evil, root), agentArgs, bytes32(0)), attacker, 1e6);
        vm.expectRevert(bytes("ERC20TransferAmountEnforcer:allowance-exceeded"));
        _redeem(attacker, _withArgs(_chain(evil, root), agentArgs, bytes32(0)), vendor, 5e6);

        // The fix that holds: trip the honest link that gave growth its authority.
        bytes32 rootHash = _hash(root); // before the prank: _hash is an external call and would consume it
        vm.prank(guardian);
        breakers.tripDelegation(address(treasury), rootHash, "compromised key: trip its grant");
        vm.expectRevert(bytes("CircuitBreakerEnforcer:delegation-tripped"));
        _redeem(attacker, _withArgs(_chain(evil, root), agentArgs, bytes32(0)), vendor, 1e6);
        assertEq(token.balanceOf(vendor), 1e6);
    }

    /// Admin powers (threat model, "upgradeability"): the DelegationManager owner can pause redemptions, which is
    /// a stop and never a spend; disabling a delegation stays with its delegator.
    function test_adminPause_onlyStops() public {
        Delegation memory root = _rootGrant(growth, 5e6, block.timestamp + 30 days, Caveat(address(0), "", ""), 1);
        uint256 before = token.balanceOf(address(treasury));
        vm.prank(attacker);
        vm.expectRevert();
        dm.pause();
        vm.prank(dm.owner());
        dm.pause();
        vm.expectRevert();
        _redeem(growth, _chain(root), vendor, 1e6);
        assertEq(token.balanceOf(address(treasury)), before);
        vm.prank(dm.owner());
        dm.unpause();
        _redeem(growth, _chain(root), vendor, 1e6);
        assertEq(token.balanceOf(vendor), 1e6);
    }
}

contract SecurityPhase5EscrowTest is Test {
    MockFiatToken internal token;
    MockValidation internal validation;
    EngagementEscrow internal escrow;
    uint256 internal buyerKey;
    address internal buyer;
    address internal payee;
    address internal validator;
    uint256 internal constant AGENT = 42;

    function setUp() public {
        token = new MockFiatToken();
        validation = new MockValidation();
        escrow = new EngagementEscrow(address(token), IERC8004Validation(address(validation)));
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        payee = makeAddr("provider-wallet");
        validator = makeAddr("validator");
        token.mint(buyer, 100e6);
    }

    function _fund(bytes32 salt) internal returns (EngagementEscrow.Terms memory t, bytes32 id) {
        t = EngagementEscrow.Terms({
            buyer: buyer,
            payee: payee,
            providerAgentId: AGENT,
            amount: 3e6,
            deadline: uint40(block.timestamp + 1 days),
            validator: validator,
            requestHash: keccak256(abi.encode("deliverable", salt)),
            minResponse: 80,
            salt: salt
        });
        id = escrow.engagementId(t);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                token.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), buyer, address(escrow), uint256(3e6), uint256(0), block.timestamp + 600, id
                    )
                )
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, digest);
        escrow.fund(t, 0, block.timestamp + 600, abi.encodePacked(r, s, v));
        validation.request(t.requestHash, validator, AGENT);
    }

    /// QM-01: before the fix, once the deadline passed anyone could refund work the validator had already passed,
    /// so a buyer (or anyone) could race the provider's `release`. Passed work is now release-only.
    function test_QM01_passedWorkIsNeverRefundable_evenAfterDeadline() public {
        (EngagementEscrow.Terms memory t, bytes32 id) = _fund("q1");
        vm.prank(validator);
        validation.respond(t.requestHash, 95);
        vm.expectRevert(EngagementEscrow.NotRefundable.selector);
        escrow.refund(id);
        vm.warp(t.deadline + 1);
        vm.prank(buyer);
        vm.expectRevert(EngagementEscrow.NotRefundable.selector);
        escrow.refund(id);
        escrow.release(id);
        assertEq(token.balanceOf(payee), 3e6);
        assertEq(escrow.totalHeld(), 0);
    }

    /// The other branches are unchanged: failed work refunds at once, unanswered work after the deadline.
    function testFuzz_QM01_refundRule(uint8 score, bool answer, uint32 late) public {
        (EngagementEscrow.Terms memory t, bytes32 id) = _fund("q2");
        score = uint8(bound(score, 1, 100));
        if (answer) {
            vm.prank(validator);
            validation.respond(t.requestHash, score);
        }
        vm.warp(block.timestamp + late);
        bool passed = answer && score >= t.minResponse;
        bool refundable = !passed && ((answer && score < t.minResponse) || block.timestamp > t.deadline);
        if (refundable) {
            escrow.refund(id);
            assertEq(token.balanceOf(buyer), 100e6);
        } else {
            vm.expectRevert(EngagementEscrow.NotRefundable.selector);
            escrow.refund(id);
        }
        assertEq(escrow.totalFunded(), escrow.totalReleased() + escrow.totalRefunded() + escrow.totalHeld());
    }
}
