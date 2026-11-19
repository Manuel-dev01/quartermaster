// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import { console2 } from "forge-std/console2.sol";
import { AevumKernelTest, IKernel } from "spikes-common/AevumKernel.sol";
import { EscrowFunder } from "../src/EscrowFunder.sol";

/// S3: a Kernel v3.1 smart account pays tUSD8 gaslessly through FiatToken v2.2's EIP-3009
/// bytes-signature overloads, which accept ERC-1271 signatures.
contract S3Test is AevumKernelTest {
    bytes32 internal constant TRANSFER_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 internal constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    uint256 internal cfoKey;
    address internal cfo;
    address internal treasury;
    address internal relayer;
    address internal vendor;
    EscrowFunder internal escrow;

    function setUp() public {
        _requireAevumFork();
        (cfo, cfoKey) = makeAddrAndKey("cfo");
        relayer = makeAddr("facilitator-relayer");
        vendor = makeAddr("vendor");
        treasury = _createKernel(cfo, bytes32(uint256(3)));
        _dealTusd8(treasury, 10e6);
        escrow = new EscrowFunder(address(TUSD8));
    }

    function _digest(bytes32 typehash, address from, address to, uint256 value, uint256 before_, bytes32 nonce)
        internal
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(abi.encode(typehash, from, to, value, uint256(0), before_, nonce));
        return keccak256(abi.encodePacked("\x19\x01", TUSD8.DOMAIN_SEPARATOR(), structHash));
    }

    function test_S3_transferWithAuthorization_kernelPayer() public {
        bytes32 nonce = keccak256("x402-payment-1");
        uint256 before_ = block.timestamp + 300;
        bytes32 digest = _digest(TRANSFER_TYPEHASH, treasury, vendor, 0.25e6, before_, nonce);
        bytes memory sig = _kernelSign1271(cfoKey, treasury, digest);
        assertEq(IKernel(treasury).isValidSignature(digest, sig), bytes4(0x1626ba7e));

        vm.prank(relayer);
        uint256 g = gasleft();
        TUSD8.transferWithAuthorization(treasury, vendor, 0.25e6, 0, before_, nonce, sig);
        console2.log("transferWithAuthorization(bytes) Kernel payer, gas:", g - gasleft());
        assertEq(TUSD8.balanceOf(vendor), 0.25e6);
        assertTrue(TUSD8.authorizationState(treasury, nonce), "nonce not consumed");

        // The nonce is the idempotency key: a replay is refused on-chain.
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: authorization is used or canceled"));
        TUSD8.transferWithAuthorization(treasury, vendor, 0.25e6, 0, before_, nonce, sig);
    }

    function test_S3_receiveWithAuthorization_kernelPayerIntoEscrow() public {
        bytes32 nonce = keccak256("engagement-7-fee");
        uint256 before_ = block.timestamp + 600;
        bytes32 digest = _digest(RECEIVE_TYPEHASH, treasury, address(escrow), 3e6, before_, nonce);
        bytes memory sig = _kernelSign1271(cfoKey, treasury, digest);

        // A relayer can't pull it (caller must be the payee)…
        vm.prank(relayer);
        vm.expectRevert(bytes("FiatTokenV2: caller must be the payee"));
        TUSD8.receiveWithAuthorization(treasury, address(escrow), 3e6, 0, before_, nonce, sig);

        // …but the escrow contract can.
        uint256 g = gasleft();
        escrow.fund(bytes32("engagement-7"), treasury, 3e6, 0, before_, nonce, sig);
        console2.log("receiveWithAuthorization(bytes) Kernel payer via escrow.fund, gas:", g - gasleft());
        assertEq(TUSD8.balanceOf(address(escrow)), 3e6);
        assertEq(escrow.held(bytes32("engagement-7")), 3e6);
    }

    function test_S3_nonOwnerSignatureRejected() public {
        (, uint256 mallory) = makeAddrAndKey("mallory");
        bytes32 nonce = keccak256("forged");
        bytes32 digest = _digest(TRANSFER_TYPEHASH, treasury, vendor, 1e6, block.timestamp + 60, nonce);
        bytes memory sig = _kernelSign1271(mallory, treasury, digest);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        TUSD8.transferWithAuthorization(treasury, vendor, 1e6, 0, block.timestamp + 60, nonce, sig);
    }

    function test_S3_signatureNotReusableForAnotherKernel() public {
        // Kernel wraps the hash in its own domain (verifyingContract = the account), so a signature made
        // for one account by the same owner can't be replayed against a sibling account.
        address sibling = _createKernel(cfo, bytes32(uint256(4)));
        _dealTusd8(sibling, 1e6);
        bytes32 nonce = keccak256("sibling");
        uint256 before_ = block.timestamp + 60;
        bytes32 digestSibling = _digest(TRANSFER_TYPEHASH, sibling, vendor, 1e6, before_, nonce);
        bytes memory sigForTreasury = _kernelSign1271(cfoKey, treasury, digestSibling);
        vm.expectRevert(bytes("FiatTokenV2: invalid signature"));
        TUSD8.transferWithAuthorization(sibling, vendor, 1e6, 0, before_, nonce, sigForTreasury);
    }

    function test_S3_eoaPayer_bytesOverload() public {
        (address payer, uint256 payerKey) = makeAddrAndKey("eoa-payer");
        _dealTusd8(payer, 1e6);
        bytes32 nonce = keccak256("eoa");
        uint256 before_ = block.timestamp + 60;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, _digest(TRANSFER_TYPEHASH, payer, vendor, 1e6, before_, nonce));
        uint256 g = gasleft();
        TUSD8.transferWithAuthorization(payer, vendor, 1e6, 0, before_, nonce, abi.encodePacked(r, s, v));
        console2.log("transferWithAuthorization(bytes) EOA payer, gas:", g - gasleft());
        assertEq(TUSD8.balanceOf(vendor), 1e6);
    }
}
