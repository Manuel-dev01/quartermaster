// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

interface IReceiveWithAuthorization {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}

/// Minimal stand-in for EngagementEscrow's funding path: only the payee contract itself can pull a
/// receiveWithAuthorization, so a relayer can't front-run the deposit into a plain transfer.
contract EscrowFunder {
    address public immutable token;
    mapping(bytes32 => uint256) public held;

    constructor(address token_) {
        token = token_;
    }

    function fund(
        bytes32 engagementId,
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external {
        IReceiveWithAuthorization(token).receiveWithAuthorization(
            from, address(this), value, validAfter, validBefore, nonce, signature
        );
        held[engagementId] += value;
    }
}
