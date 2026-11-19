// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { CaveatEnforcer } from "@metamask/delegation-framework/enforcers/CaveatEnforcer.sol";
import { ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { ExecutionLib } from "@erc7579/lib/ExecutionLib.sol";
import { MerkleProof } from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import { VerifiedPayeeRegistry } from "../payees/VerifiedPayeeRegistry.sol";

/// @title VerifiedPayeeEnforcer
/// @notice The redemption must be an ERC-20 `transfer(payee, amount)` whose payee is verified, so a hijacked
///         agent (prompt injection, a lookalike address) can't pay anyone else. Two modes:
///           MODE_ERC8004: payee is ERC-8004 agent `agentId`'s current agentWallet with a cached reputation
///                         ≥ minScore from ≥ minCount reviews, at most maxAge seconds old. Args: abi.encode(agentId).
///           MODE_MERKLE:  payee is in an allowlist Merkle tree (OpenZeppelin standard leaf
///                         keccak256(bytes.concat(keccak256(abi.encode(payee))))). Args: abi.encode(bytes32[] proof).
/// @dev Terms: abi.encode(uint8 mode, address registry, bytes32 merkleRoot, uint8 minScore, uint64 minCount,
///      uint40 maxAge). Args are unsigned: the redeemer picks the agentId or proof, but can't pick an unverified
///      payee. Pair with AllowedTargets (the token) and AllowedMethods (transfer).
contract VerifiedPayeeEnforcer is CaveatEnforcer {
    using ExecutionLib for bytes;

    uint8 public constant MODE_ERC8004 = 1;
    uint8 public constant MODE_MERKLE = 2;
    bytes4 internal constant TRANSFER = 0xa9059cbb; // transfer(address,uint256)

    struct Terms {
        uint8 mode;
        address registry;
        bytes32 merkleRoot;
        uint8 minScore;
        uint64 minCount;
        uint40 maxAge;
    }

    function beforeHook(
        bytes calldata _terms,
        bytes calldata _args,
        ModeCode _mode,
        bytes calldata _executionCallData,
        bytes32,
        address,
        address
    )
        public
        view
        override
        onlySingleCallTypeMode(_mode)
        onlyDefaultExecutionMode(_mode)
    {
        address payee = payeeOf(_executionCallData);
        Terms memory t = getTermsInfo(_terms);
        if (t.mode == MODE_ERC8004) {
            require(_args.length == 32, "VerifiedPayeeEnforcer:invalid-args");
            uint256 agentId = abi.decode(_args, (uint256));
            require(
                VerifiedPayeeRegistry(t.registry).isVerified(payee, agentId, t.minScore, t.minCount, t.maxAge),
                "VerifiedPayeeEnforcer:payee-not-verified"
            );
        } else if (t.mode == MODE_MERKLE) {
            bytes32[] memory proof = abi.decode(_args, (bytes32[]));
            bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(payee))));
            require(MerkleProof.verify(proof, t.merkleRoot, leaf), "VerifiedPayeeEnforcer:payee-not-allowlisted");
        } else {
            revert("VerifiedPayeeEnforcer:invalid-mode");
        }
    }

    function getTermsInfo(bytes calldata _terms) public pure returns (Terms memory t) {
        require(_terms.length == 192, "VerifiedPayeeEnforcer:invalid-terms-length");
        (t.mode, t.registry, t.merkleRoot, t.minScore, t.minCount, t.maxAge) =
            abi.decode(_terms, (uint8, address, bytes32, uint8, uint64, uint40));
    }

    /// @notice The payee of a single-call `transfer(address,uint256)` execution.
    function payeeOf(bytes calldata _executionCallData) public pure returns (address payee) {
        (,, bytes calldata callData) = _executionCallData.decodeSingle();
        require(callData.length == 68 && bytes4(callData[:4]) == TRANSFER, "VerifiedPayeeEnforcer:not-a-transfer");
        payee = abi.decode(callData[4:36], (address));
    }
}
