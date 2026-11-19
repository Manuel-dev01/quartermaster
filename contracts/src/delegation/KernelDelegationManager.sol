// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { DelegationManager } from "@metamask/delegation-framework/DelegationManager.sol";

/// @title KernelDelegationManager
/// @notice The stock MetaMask DelegationManager plus the four ERC-7579 module functions Kernel v3.1
///         calls while installing an executor. Redemption logic is inherited unchanged.
/// @dev Kernel's installModule(MODULE_TYPE_EXECUTOR, …) calls `executor.onInstall(data)`, and its
///      selector-install path calls `isModuleType(2)`. The stock DelegationManager has neither and no
///      fallback, so installing it directly reverts (proved in S2.t.sol). These no-ops hold no state:
///      the manager keeps no per-account config, and authority comes only from signed delegations.
contract KernelDelegationManager is DelegationManager {
    uint256 internal constant MODULE_TYPE_EXECUTOR = 2;

    constructor(address owner_) DelegationManager(owner_) { }

    /// Non-payable on purpose: Kernel calls these with no value, and the manager has no way to return ETH.
    function onInstall(bytes calldata) external { }

    function onUninstall(bytes calldata) external { }

    function isModuleType(uint256 moduleTypeId) external pure returns (bool) {
        return moduleTypeId == MODULE_TYPE_EXECUTOR;
    }

    function isInitialized(address) external pure returns (bool) {
        return true;
    }
}
