// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @notice The write + read surface of the ERC-8004 v1 registries (erc-8004/erc-8004-contracts, commit b9e466c) that
///         Quartermaster's deploy/register scripts and integration tests call. The registries are compiled
///         separately (solc 0.8.24, viaIR, OZ 5.4; see foundry.toml), so our code talks to them only via these
///         interfaces. Contracts in src/ keep using the narrow read-only slices in IERC8004.sol.
interface IERC8004IdentityRegistry {
    function register(string calldata agentURI) external returns (uint256 agentId);
    function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes calldata signature) external;
    function getAgentWallet(uint256 agentId) external view returns (address);
    function ownerOf(uint256 agentId) external view returns (address);
    function tokenURI(uint256 agentId) external view returns (string memory);
    function transferFrom(address from, address to, uint256 agentId) external;
    function eip712Domain()
        external
        view
        returns (
            bytes1 fields,
            string memory name,
            string memory version,
            uint256 chainId,
            address verifyingContract,
            bytes32 salt,
            uint256[] memory extensions
        );
    function getVersion() external pure returns (string memory);
}

interface IERC8004ReputationRegistry {
    function giveFeedback(
        uint256 agentId,
        int128 value,
        uint8 valueDecimals,
        string calldata tag1,
        string calldata tag2,
        string calldata endpoint,
        string calldata feedbackURI,
        bytes32 feedbackHash
    ) external;
    function getSummary(uint256 agentId, address[] calldata clientAddresses, string calldata tag1, string calldata tag2)
        external
        view
        returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals);
    function getLastIndex(uint256 agentId, address clientAddress) external view returns (uint64);
    function getIdentityRegistry() external view returns (address);
}

interface IERC8004ValidationRegistry {
    function validationRequest(address validatorAddress, uint256 agentId, string calldata requestURI, bytes32 requestHash)
        external;
    function validationResponse(
        bytes32 requestHash,
        uint8 response,
        string calldata responseURI,
        bytes32 responseHash,
        string calldata tag
    ) external;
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
    function getIdentityRegistry() external view returns (address);
}

/// @notice The UUPS + Ownable surface every registry proxy (and the HardhatMinimalUUPS bootstrap) exposes.
interface IERC8004Upgradeable {
    function upgradeToAndCall(address newImplementation, bytes calldata data) external payable;
    function owner() external view returns (address);
    function getVersion() external pure returns (string memory);
}

/// @notice EIP-712 hashing for `setAgentWallet` proofs (domain "ERC8004IdentityRegistry", version "1").
library ERC8004WalletProof {
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant AGENT_WALLET_SET_TYPEHASH =
        keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)");

    /// @notice The digest the new wallet signs (ECDSA for an EOA, ERC-1271 for a smart account).
    function digest(address identity, uint256 agentId, address newWallet, address owner, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        bytes32 domain = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH, keccak256("ERC8004IdentityRegistry"), keccak256("1"), block.chainid, identity
            )
        );
        return keccak256(
            abi.encodePacked(
                "\x19\x01", domain, keccak256(abi.encode(AGENT_WALLET_SET_TYPEHASH, agentId, newWallet, owner, deadline))
            )
        );
    }
}
