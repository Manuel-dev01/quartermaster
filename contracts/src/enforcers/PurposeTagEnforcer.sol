// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { CaveatEnforcer } from "@metamask/delegation-framework/enforcers/CaveatEnforcer.sol";
import { ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { ExecutionLib } from "@erc7579/lib/ExecutionLib.sol";

/// @title PurposeTagEnforcer
/// @notice Binds a task or invoice id to a redemption and emits it, so every payment carries its "why" on-chain
///         for lineage and accounting.
/// @dev Terms: empty (any non-zero purpose) or 32 bytes (the purpose must equal it, e.g. a single-use approval
///      delegation bound to one invoice). Args (set by the redeemer, unsigned): the 32-byte purpose.
///      The event is keyed by msg.sender (the DelegationManager), so a direct call can't forge a record that
///      indexers attribute to the manager.
contract PurposeTagEnforcer is CaveatEnforcer {
    using ExecutionLib for bytes;

    event PurposeTagged(
        address indexed delegationManager,
        bytes32 indexed delegationHash,
        bytes32 indexed purpose,
        address redeemer,
        address target,
        bytes4 selector
    );

    function beforeHook(bytes calldata _terms, bytes calldata _args, ModeCode, bytes calldata, bytes32, address, address)
        public
        pure
        override
    {
        bytes32 purpose = _purpose(_args);
        if (_terms.length == 32) {
            require(purpose == bytes32(_terms), "PurposeTagEnforcer:purpose-mismatch");
        } else {
            require(_terms.length == 0, "PurposeTagEnforcer:invalid-terms-length");
        }
    }

    function afterHook(
        bytes calldata,
        bytes calldata _args,
        ModeCode,
        bytes calldata _executionCallData,
        bytes32 _delegationHash,
        address,
        address _redeemer
    )
        public
        override
    {
        address target = address(0);
        bytes4 selector = bytes4(0);
        if (_executionCallData.length >= 52) {
            bytes calldata callData;
            (target,, callData) = _executionCallData.decodeSingle();
            if (callData.length >= 4) selector = bytes4(callData[:4]);
        }
        emit PurposeTagged(msg.sender, _delegationHash, _purpose(_args), _redeemer, target, selector);
    }

    function _purpose(bytes calldata _args) private pure returns (bytes32 purpose) {
        require(_args.length == 32, "PurposeTagEnforcer:invalid-args-length");
        purpose = bytes32(_args);
        require(purpose != bytes32(0), "PurposeTagEnforcer:missing-purpose");
    }
}
