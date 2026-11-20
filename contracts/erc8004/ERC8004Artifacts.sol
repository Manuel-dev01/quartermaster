// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// Build target only: makes Foundry compile the ERC-8004 v1 registries (erc-8004/erc-8004-contracts, commit b9e466c,
// MIT per SPDX headers) with upstream's settings (solc 0.8.24, viaIR, shanghai, OpenZeppelin 5.4.0; see
// [profile.erc8004] in foundry.toml). Nothing here is deployed. Scripts and tests load the artifacts by
// path from out/erc8004 (vm.getCode), so our 0.8.23 code never shares a compilation unit with them.
import { ERC1967Proxy } from "../lib/erc-8004-contracts/contracts/ERC1967Proxy.sol";
import { HardhatMinimalUUPS } from "../lib/erc-8004-contracts/contracts/HardhatMinimalUUPS.sol";
import { IdentityRegistryUpgradeable } from "../lib/erc-8004-contracts/contracts/IdentityRegistryUpgradeable.sol";
import { ReputationRegistryUpgradeable } from
    "../lib/erc-8004-contracts/contracts/ReputationRegistryUpgradeable.sol";
import { ValidationRegistryUpgradeable } from
    "../lib/erc-8004-contracts/contracts/ValidationRegistryUpgradeable.sol";
