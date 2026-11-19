// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Test } from "forge-std/Test.sol";
import { EngagementEscrow } from "../../src/escrow/EngagementEscrow.sol";
import { IERC8004Validation } from "../../src/interfaces/IERC8004.sol";
import { MockFiatToken, MockValidation } from "../utils/Mocks.sol";

contract EscrowHandler is Test {
    MockFiatToken public token;
    MockValidation public validation;
    EngagementEscrow public escrow;
    uint256 internal buyerKey;
    address public buyer;
    address public payee;
    address public validator;
    bytes32[] public ids;
    EngagementEscrow.Terms[] internal terms;
    uint256 internal nonce;

    constructor() {
        token = new MockFiatToken();
        validation = new MockValidation();
        escrow = new EngagementEscrow(address(token), IERC8004Validation(address(validation)));
        (buyer, buyerKey) = makeAddrAndKey("buyer");
        payee = makeAddr("payee");
        validator = makeAddr("validator");
        token.mint(buyer, 1_000_000e6);
    }

    function fund(uint128 amount, uint40 life) external {
        amount = uint128(bound(amount, 1, 1_000e6));
        EngagementEscrow.Terms memory t = EngagementEscrow.Terms({
            buyer: buyer,
            payee: payee,
            providerAgentId: 7,
            amount: amount,
            deadline: uint40(block.timestamp + bound(life, 1, 3 days)),
            validator: validator,
            requestHash: keccak256(abi.encode(++nonce)),
            minResponse: 80,
            salt: bytes32(nonce)
        });
        bytes32 id = escrow.engagementId(t);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                token.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), buyer, address(escrow), uint256(amount), uint256(0), block.timestamp + 60, id)
                )
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, digest);
        escrow.fund(t, 0, block.timestamp + 60, abi.encodePacked(r, s, v));
        ids.push(id);
        terms.push(t);
        validation.request(t.requestHash, validator, 7);
    }

    function validate(uint256 seed, uint8 score) external {
        if (ids.length == 0) return;
        bytes32 rh = terms[seed % ids.length].requestHash;
        vm.prank(validator);
        validation.respond(rh, uint8(bound(score, 0, 100)));
    }

    function release(uint256 seed) external {
        if (ids.length == 0) return;
        try escrow.release(ids[seed % ids.length]) { } catch { }
    }

    function accept(uint256 seed) external {
        if (ids.length == 0) return;
        vm.prank(buyer);
        try escrow.accept(ids[seed % ids.length]) { } catch { }
    }

    function refund(uint256 seed) external {
        if (ids.length == 0) return;
        try escrow.refund(ids[seed % ids.length]) { } catch { }
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 0, 1 days));
    }
}

contract EscrowInvariantsTest is Test {
    EscrowHandler internal h;

    function setUp() public {
        h = new EscrowHandler();
        targetContract(address(h));
    }

    /// I7: escrow conserves funds: funded = released + refunded + held, and the balance backs what is held.
    function invariant_I7_conservation() public view {
        EngagementEscrow e = h.escrow();
        assertEq(e.totalFunded(), e.totalReleased() + e.totalRefunded() + e.totalHeld(), "I7: accounting");
        assertEq(h.token().balanceOf(address(e)), e.totalHeld(), "I7: balance != held");
        assertEq(
            h.token().balanceOf(h.payee()) + h.token().balanceOf(h.buyer()) + e.totalHeld(), 1_000_000e6, "I7: tokens created or lost"
        );
    }
}
