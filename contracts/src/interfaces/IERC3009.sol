// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

/// @notice EIP-3009 with Circle FiatToken v2.2's bytes-signature overloads (ERC-1271 payers). tUSD8 implements it.
interface IERC3009 {
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;

    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}
