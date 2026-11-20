// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Test } from "forge-std/Test.sol";
import { EngagementEscrow } from "../../src/escrow/EngagementEscrow.sol";
import { IERC8004Validation } from "../../src/interfaces/IERC8004.sol";
import { MockFiatToken, MockTreasury, MockValidation } from "../utils/Mocks.sol";

contract EngagementEscrowTest is Test {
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
        (buyer, buyerKey) = makeAddrAndKey("growth-agent");
        payee = makeAddr("translator-wallet");
        validator = makeAddr("deterministic-validator");
        token.mint(buyer, 100e6);
    }

    function _terms(uint128 amount, bytes32 salt) internal view returns (EngagementEscrow.Terms memory t) {
        t = EngagementEscrow.Terms({
            buyer: buyer,
            payee: payee,
            providerAgentId: AGENT,
            amount: amount,
            deadline: uint40(block.timestamp + 1 days),
            validator: validator,
            requestHash: keccak256(abi.encode("deliverable", salt)),
            minResponse: 80,
            salt: salt
        });
    }

    function _sig(uint256 key, address from, uint256 amount, bytes32 nonce) internal view returns (bytes memory) {
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                token.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, address(escrow), amount, uint256(0), block.timestamp + 600, nonce
                    )
                )
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _fund(EngagementEscrow.Terms memory t) internal returns (bytes32 id) {
        id = escrow.engagementId(t);
        id = escrow.fund(t, 0, block.timestamp + 600, _sig(buyerKey, t.buyer, t.amount, id));
    }

    function _validate(EngagementEscrow.Terms memory t, uint8 score) internal {
        validation.request(t.requestHash, validator, AGENT);
        vm.prank(validator);
        validation.respond(t.requestHash, score);
    }

    function test_fund_thenReleaseOnValidation() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "e1");
        bytes32 id = _fund(t);
        assertEq(token.balanceOf(address(escrow)), 3e6);
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(id);
        _validate(t, 92);
        escrow.release(id); // anyone can trigger
        assertEq(token.balanceOf(payee), 3e6);
        vm.expectRevert(abi.encodeWithSelector(EngagementEscrow.NotFunded.selector, id));
        escrow.release(id);
    }

    function test_validationBelowThreshold_refundsImmediately() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "e2");
        bytes32 id = _fund(t);
        _validate(t, 40);
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(id);
        escrow.refund(id);
        assertEq(token.balanceOf(buyer), 100e6);
    }

    function test_refundOnlyAfterDeadline_whenUnvalidated() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "e3");
        bytes32 id = _fund(t);
        vm.expectRevert(EngagementEscrow.NotRefundable.selector);
        escrow.refund(id);
        vm.warp(t.deadline + 1);
        escrow.refund(id);
        assertEq(token.balanceOf(buyer), 100e6);
    }

    /// Regression: ERC-8004's registry stamps lastUpdate on the *request*. A pending request (response 0, no hash)
    /// must neither release nor let anyone refund the buyer before the validator answers.
    function test_pendingRequestIsNotAFailingScore() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "r1");
        bytes32 id = _fund(t);
        validation.request(t.requestHash, validator, AGENT);
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(id);
        vm.expectRevert(EngagementEscrow.NotRefundable.selector);
        escrow.refund(id);
        vm.prank(validator);
        validation.respond(t.requestHash, 85);
        escrow.release(id);
        assertEq(token.balanceOf(payee), 3e6);
    }

    /// A 0 with a report hash is a real (failing) answer; a bare 0 is indistinguishable from pending.
    function test_zeroScore_hashedRefundsNow_bareWaitsForDeadline() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "r2");
        bytes32 id = _fund(t);
        validation.request(t.requestHash, validator, AGENT);
        vm.prank(validator);
        validation.respondWith(t.requestHash, 0, keccak256("report"));
        escrow.refund(id);
        assertEq(token.balanceOf(buyer), 100e6);

        t = _terms(3e6, "r3");
        id = _fund(t);
        validation.request(t.requestHash, validator, AGENT);
        vm.prank(validator);
        validation.respondWith(t.requestHash, 0, bytes32(0));
        vm.expectRevert(EngagementEscrow.NotRefundable.selector);
        escrow.refund(id);
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(id);
        vm.warp(t.deadline + 1);
        escrow.refund(id);
        assertEq(token.balanceOf(buyer), 100e6);
    }

    function test_buyerCanAcceptEarly_othersCannot() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "e4");
        bytes32 id = _fund(t);
        vm.prank(payee);
        vm.expectRevert(EngagementEscrow.NotBuyer.selector);
        escrow.accept(id);
        vm.prank(buyer);
        escrow.accept(id);
        assertEq(token.balanceOf(payee), 3e6);
    }

    function test_wrongValidatorOrAgentDoesNotRelease() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "e5");
        bytes32 id = _fund(t);
        address impostor = makeAddr("impostor-validator");
        validation.request(t.requestHash, impostor, AGENT);
        vm.prank(impostor);
        validation.respond(t.requestHash, 100);
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(id);
    }

    function test_signatureCommitsToTerms() public {
        EngagementEscrow.Terms memory t = _terms(3e6, "e6");
        bytes memory sig = _sig(buyerKey, buyer, t.amount, escrow.engagementId(t));
        // A relayer swaps the payee: the id (= EIP-3009 nonce) changes, so the buyer's signature no longer matches.
        EngagementEscrow.Terms memory evil = _terms(3e6, "e6"); // a copy: memory structs alias on assignment
        evil.payee = makeAddr("0xBAD");
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        escrow.fund(evil, 0, block.timestamp + 600, sig);
        // The genuine terms fund, once.
        escrow.fund(t, 0, block.timestamp + 600, sig);
        vm.expectRevert(abi.encodeWithSelector(EngagementEscrow.AlreadyExists.selector, escrow.engagementId(t)));
        escrow.fund(t, 0, block.timestamp + 600, sig);
    }

    function test_smartAccountBuyer_ERC1271() public {
        (address cfo, uint256 cfoKey) = makeAddrAndKey("cfo");
        MockTreasury kernelLike = new MockTreasury(cfo, address(0));
        token.mint(address(kernelLike), 10e6);
        EngagementEscrow.Terms memory t = _terms(2e6, "e7");
        t.buyer = address(kernelLike);
        bytes32 id = escrow.engagementId(t);
        escrow.fund(t, 0, block.timestamp + 600, _sig(cfoKey, address(kernelLike), t.amount, id));
        assertEq(token.balanceOf(address(escrow)), 2e6);
    }

    function test_badTermsRejected() public {
        EngagementEscrow.Terms memory t = _terms(0, "e8");
        vm.expectRevert(EngagementEscrow.BadTerms.selector);
        escrow.fund(t, 0, block.timestamp + 600, "");
        t = _terms(1e6, "e9");
        t.deadline = uint40(block.timestamp);
        vm.expectRevert(EngagementEscrow.BadTerms.selector);
        escrow.fund(t, 0, block.timestamp + 600, "");
    }

    function testFuzz_conservation(uint128 a, uint128 b, uint8 score) public {
        a = uint128(bound(a, 1, 40e6));
        b = uint128(bound(b, 1, 40e6));
        score = uint8(bound(score, 0, 100)); // ERC-8004 responses are 0..100 (the registry reverts above)
        EngagementEscrow.Terms memory t1 = _terms(a, "f1");
        EngagementEscrow.Terms memory t2 = _terms(b, "f2");
        bytes32 id1 = _fund(t1);
        _fund(t2);
        _validate(t1, score);
        if (score >= 80) escrow.release(id1);
        else escrow.refund(id1);
        assertEq(escrow.totalFunded(), escrow.totalReleased() + escrow.totalRefunded() + escrow.totalHeld());
        assertEq(token.balanceOf(address(escrow)), escrow.totalHeld());
        assertEq(escrow.totalHeld(), b);
    }
}
