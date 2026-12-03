// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import { CommonBase } from "forge-std/Base.sol";
import { IERC8004Upgradeable } from "../../src/interfaces/IERC8004Registries.sol";

/// Deploys the ERC-8004 v1 Identity, Reputation and Validation registries (erc-8004/erc-8004-contracts, commit b9e466c)
/// exactly the way spike S4 proved on Shanghai, and the way upstream deploys them:
///   ERC1967Proxy(bootstrap, HardhatMinimalUUPS.initialize(identity))  →  owner = msg.sender (the creator)
///   proxy.upgradeToAndCall(realImpl, realImpl.initialize…)            →  only that owner can do this
/// Every CREATE is a plain CREATE from the calling context: in a broadcast script that is the broadcaster EOA,
/// so the broadcaster owns the proxies. Never route the proxies through the Arachnid CREATE2 factory (the factory
/// would own them) and never use upstream's `MinimalUUPS` (it hard-codes the ERC-8004 team's owner). See spike S4.
///
/// The registries compile under their own Foundry profile (solc 0.8.24, viaIR, OZ 5.4: [profile.erc8004]), so they're
/// loaded by artifact path instead of imported. Build them first: `FOUNDRY_PROFILE=erc8004 forge build`.
abstract contract ERC8004Deployer is CommonBase {
    // Artifacts from `FOUNDRY_PROFILE=erc8004 forge build` (out/erc8004, see foundry.toml). The proxy is the
    // erc-8004 re-export of OZ 5.4's ERC1967Proxy.
    string internal constant ART_PROXY = "out/erc8004/ERC1967Proxy.sol/ERC1967Proxy.json";
    string internal constant ART_BOOTSTRAP = "out/erc8004/HardhatMinimalUUPS.sol/HardhatMinimalUUPS.json";
    string internal constant ART_IDENTITY =
        "out/erc8004/IdentityRegistryUpgradeable.sol/IdentityRegistryUpgradeable.json";
    string internal constant ART_REPUTATION =
        "out/erc8004/ReputationRegistryUpgradeable.sol/ReputationRegistryUpgradeable.json";
    string internal constant ART_VALIDATION =
        "out/erc8004/ValidationRegistryUpgradeable.sol/ValidationRegistryUpgradeable.json";

    struct ERC8004Set {
        address identity;
        address reputation;
        address validation;
        address bootstrap;
        address identityImpl;
        address reputationImpl;
        address validationImpl;
    }

    function _deployERC8004() internal returns (ERC8004Set memory s) {
        s.bootstrap = _create(vm.getCode(ART_BOOTSTRAP), "");

        s.identity = _proxy(s.bootstrap, address(0));
        s.identityImpl = _create(vm.getCode(ART_IDENTITY), "");
        IERC8004Upgradeable(s.identity).upgradeToAndCall(s.identityImpl, abi.encodeWithSignature("initialize()"));

        s.reputation = _proxy(s.bootstrap, s.identity);
        s.reputationImpl = _create(vm.getCode(ART_REPUTATION), "");
        IERC8004Upgradeable(s.reputation).upgradeToAndCall(
            s.reputationImpl, abi.encodeWithSignature("initialize(address)", s.identity)
        );

        s.validation = _proxy(s.bootstrap, s.identity);
        s.validationImpl = _create(vm.getCode(ART_VALIDATION), "");
        IERC8004Upgradeable(s.validation).upgradeToAndCall(
            s.validationImpl, abi.encodeWithSignature("initialize(address)", s.identity)
        );
    }

    function _proxy(address bootstrap, address identityArg) internal returns (address) {
        return _create(
            vm.getCode(ART_PROXY), abi.encode(bootstrap, abi.encodeWithSignature("initialize(address)", identityArg))
        );
    }

    function _create(bytes memory code, bytes memory args) internal returns (address addr) {
        bytes memory initCode = abi.encodePacked(code, args);
        assembly {
            addr := create(0, add(initCode, 0x20), mload(initCode))
        }
        require(addr != address(0) && addr.code.length > 0, "ERC8004Deployer: CREATE failed");
    }
}
