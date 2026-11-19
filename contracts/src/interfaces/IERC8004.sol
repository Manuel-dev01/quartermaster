// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

/// @notice The slices of the ERC-8004 v1 registries Quartermaster reads (erc-8004/erc-8004-contracts @ b9e466c).
interface IERC8004Identity {
    function getAgentWallet(uint256 agentId) external view returns (address);
    function ownerOf(uint256 agentId) external view returns (address);
}

interface IERC8004Reputation {
    function getSummary(uint256 agentId, address[] calldata clientAddresses, string calldata tag1, string calldata tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals);
}

interface IERC8004Validation {
    function getValidationStatus(bytes32 requestHash)
        external
        view
        returns (
            address validatorAddress,
            uint256 agentId,
            uint8 response,
            bytes32 responseHash,
            string memory tag,
            uint256 lastUpdate
        );
}
