// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Script } from "forge-std/Script.sol";
import { VmSafe } from "forge-std/Vm.sol";
import { console2 } from "forge-std/console2.sol";
import { ERC8004Deployer } from "./lib/ERC8004Deployer.sol";
import { VerifiedPayeeRegistry } from "../src/payees/VerifiedPayeeRegistry.sol";
import { EngagementEscrow } from "../src/escrow/EngagementEscrow.sol";
import { IERC8004Identity, IERC8004Reputation, IERC8004Validation } from "../src/interfaces/IERC8004.sol";
import {
    IERC8004Upgradeable,
    IERC8004ReputationRegistry,
    IERC8004ValidationRegistry
} from "../src/interfaces/IERC8004Registries.sol";

/// Phase 2: ERC-8004 v1 Identity / Reputation / Validation registries on Aevum, plus the Quartermaster contracts
/// that read them (VerifiedPayeeRegistry, EngagementEscrow).
///   - Registries: plain CREATE from the broadcaster, proxy → HardhatMinimalUUPS → upgradeToAndCall(real impl);
///     the broadcaster owns the proxies (script/lib/ERC8004Deployer.sol, spike S4).
///   - VerifiedPayeeRegistry + EngagementEscrow: CREATE2 via the Arachnid deployer with the same salt scheme as
///     DeployQuartermaster, so `DeployQuartermaster` with ERC8004_* set would find (and keep) the same addresses.
/// Idempotent: registries already recorded in deployments/<chainid>.json (with code) are kept, and so is anything
/// already at its CREATE2 address. Merges into deployments/<chainid>.json and keeps every existing key.
///
/// Env: QM_OWNER (payee-registry owner; default: the broadcaster), QM_SALT (default "quartermaster.v1"),
///      TUSD8 (default Aevum tUSD8), QM_COMMIT.
contract DeployERC8004 is Script, ERC8004Deployer {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    string internal constant J = "deployments";

    bytes32 internal salt;
    string internal out;

    function run() external {
        salt = keccak256(bytes(vm.envOr("QM_SALT", string("quartermaster.v1"))));
        address tusd8 = vm.envOr("TUSD8", address(0x456569838f1d43009A91ebA4263147Afd7233483));
        string memory path = string.concat(vm.projectRoot(), "/../deployments/", vm.toString(block.chainid), ".json");
        string memory existing = vm.exists(path) ? vm.readFile(path) : "{}";
        out = vm.serializeJson(J, existing); // seed with every existing key

        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        address owner = vm.envOr("QM_OWNER", me);

        ERC8004Set memory s;
        s.identity = _recorded(existing, "ERC8004IdentityRegistry");
        s.reputation = _recorded(existing, "ERC8004ReputationRegistry");
        s.validation = _recorded(existing, "ERC8004ValidationRegistry");
        bool fresh = s.identity == address(0) || s.reputation == address(0) || s.validation == address(0);
        if (fresh) {
            s = _deployERC8004();
            console2.log("deployed ERC-8004 Identity  ", s.identity);
            console2.log("deployed ERC-8004 Reputation", s.reputation);
            console2.log("deployed ERC-8004 Validation", s.validation);
        } else {
            console2.log("kept     ERC-8004 Identity  ", s.identity);
            console2.log("kept     ERC-8004 Reputation", s.reputation);
            console2.log("kept     ERC-8004 Validation", s.validation);
        }
        require(IERC8004ReputationRegistry(s.reputation).getIdentityRegistry() == s.identity, "reputation: wrong identity");
        require(IERC8004ValidationRegistry(s.validation).getIdentityRegistry() == s.identity, "validation: wrong identity");
        require(
            keccak256(bytes(IERC8004Upgradeable(s.identity).getVersion())) != keccak256("0.0.1"),
            "identity proxy still points at the bootstrap"
        );

        address payees = _deploy2(
            "VerifiedPayeeRegistry",
            abi.encodePacked(
                type(VerifiedPayeeRegistry).creationCode,
                abi.encode(owner, IERC8004Identity(s.identity), IERC8004Reputation(s.reputation))
            )
        );
        _deploy2(
            "EngagementEscrow",
            abi.encodePacked(type(EngagementEscrow).creationCode, abi.encode(tusd8, IERC8004Validation(s.validation)))
        );
        vm.stopBroadcast();
        require(VerifiedPayeeRegistry(payees).owner() == owner, "payee registry owner mismatch");

        vm.serializeAddress(J, "ERC8004IdentityRegistry", s.identity);
        vm.serializeAddress(J, "ERC8004ReputationRegistry", s.reputation);
        vm.serializeAddress(J, "ERC8004ValidationRegistry", s.validation);
        vm.serializeAddress(J, "ERC8004Owner", IERC8004Upgradeable(s.identity).owner());
        if (fresh) {
            vm.serializeAddress(J, "ERC8004Bootstrap", s.bootstrap);
            vm.serializeAddress(J, "ERC8004IdentityImpl", s.identityImpl);
            vm.serializeAddress(J, "ERC8004ReputationImpl", s.reputationImpl);
            vm.serializeAddress(J, "ERC8004ValidationImpl", s.validationImpl);
            vm.serializeUint(J, "erc8004Block", block.number);
            vm.serializeString(J, "erc8004Commit", vm.envOr("QM_COMMIT", string("unknown")));
        }
        out = vm.serializeAddress(J, "VerifiedPayeeRegistryOwner", owner);
        if (vm.isContext(VmSafe.ForgeContext.ScriptDryRun)) {
            console2.log("dry run (no --broadcast): not writing", path);
            return;
        }
        vm.writeJson(out, path);
        console2.log("wrote", path);
    }

    /// A registry address from the deployments file, only if it has code on this chain.
    function _recorded(string memory json, string memory key) internal view returns (address a) {
        string memory k = string.concat(".", key);
        if (!vm.keyExistsJson(json, k)) return address(0);
        a = vm.parseJsonAddress(json, k);
        if (a.code.length == 0) a = address(0);
    }

    function _deploy2(string memory name, bytes memory initCode) internal returns (address addr) {
        addr = vm.computeCreate2Address(salt, keccak256(initCode), CREATE2_DEPLOYER);
        if (addr.code.length == 0) {
            (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, initCode));
            require(ok && addr.code.length > 0, string.concat("CREATE2 failed: ", name));
            console2.log("deployed", name, addr);
        } else {
            console2.log("kept    ", name, addr);
        }
        out = vm.serializeAddress(J, name, addr);
    }
}
