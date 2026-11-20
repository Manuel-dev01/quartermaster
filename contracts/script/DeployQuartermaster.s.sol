// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Script } from "forge-std/Script.sol";
import { VmSafe } from "forge-std/Vm.sol";
import { console2 } from "forge-std/console2.sol";
import { AllowedTargetsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedTargetsEnforcer.sol";
import { AllowedMethodsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedMethodsEnforcer.sol";
import { ERC20TransferAmountEnforcer } from
    "@metamask/delegation-framework/enforcers/ERC20TransferAmountEnforcer.sol";
import { ERC20PeriodTransferEnforcer } from
    "@metamask/delegation-framework/enforcers/ERC20PeriodTransferEnforcer.sol";
import { RedeemerEnforcer } from "@metamask/delegation-framework/enforcers/RedeemerEnforcer.sol";
import { ValueLteEnforcer } from "@metamask/delegation-framework/enforcers/ValueLteEnforcer.sol";
import { TimestampEnforcer } from "@metamask/delegation-framework/enforcers/TimestampEnforcer.sol";
import { LimitedCallsEnforcer } from "@metamask/delegation-framework/enforcers/LimitedCallsEnforcer.sol";

import { KernelDelegationManager } from "../src/delegation/KernelDelegationManager.sol";
import { BreakerRegistry } from "../src/breaker/BreakerRegistry.sol";
import { CircuitBreakerEnforcer } from "../src/enforcers/CircuitBreakerEnforcer.sol";
import { PurposeTagEnforcer } from "../src/enforcers/PurposeTagEnforcer.sol";
import { VerifiedPayeeEnforcer } from "../src/enforcers/VerifiedPayeeEnforcer.sol";
import { VerifiedPayeeRegistry } from "../src/payees/VerifiedPayeeRegistry.sol";
import { EngagementEscrow } from "../src/escrow/EngagementEscrow.sol";
import { IERC8004Identity, IERC8004Reputation, IERC8004Validation } from "../src/interfaces/IERC8004.sol";

/// Deterministic deployment of the Quartermaster contracts through the Arachnid CREATE2 deployer
/// (0x4e59…956C, live on Aevum). Idempotent: anything already at its CREATE2 address is kept.
/// Writes deployments/<chainid>.json, merging: keys already in the file are kept unless redeployed here.
///
/// Env: QM_OWNER (DelegationManager / payee-registry owner; default: the broadcaster),
///      QM_SALT (default "quartermaster.v1"),
///      ERC8004_IDENTITY, ERC8004_REPUTATION, ERC8004_VALIDATION (optional; Phase 2: enable the
///      VerifiedPayeeRegistry and EngagementEscrow), TUSD8 (default Aevum tUSD8).
contract DeployQuartermaster is Script {
    address internal constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    bytes32 internal salt;
    string internal json = "deployments";
    string internal out;

    function run() external {
        salt = keccak256(bytes(vm.envOr("QM_SALT", string("quartermaster.v1"))));
        require(CREATE2_DEPLOYER.code.length > 0, "Arachnid CREATE2 deployer missing on this chain");
        string memory path = string.concat(vm.projectRoot(), "/../deployments/", vm.toString(block.chainid), ".json");
        // Merge: keep every key already recorded (e.g. the ERC-8004 registries from DeployERC8004.s.sol).
        if (vm.exists(path)) out = vm.serializeJson(json, vm.readFile(path));
        vm.startBroadcast();
        (, address me,) = vm.readCallers();
        address owner = vm.envOr("QM_OWNER", me);
        address tusd8 = vm.envOr("TUSD8", address(0x456569838f1d43009A91ebA4263147Afd7233483));

        address dm = _deploy("KernelDelegationManager", abi.encodePacked(type(KernelDelegationManager).creationCode, abi.encode(owner)));
        _deploy("AllowedTargetsEnforcer", type(AllowedTargetsEnforcer).creationCode);
        _deploy("AllowedMethodsEnforcer", type(AllowedMethodsEnforcer).creationCode);
        _deploy("ValueLteEnforcer", type(ValueLteEnforcer).creationCode);
        _deploy("ERC20TransferAmountEnforcer", type(ERC20TransferAmountEnforcer).creationCode);
        _deploy("ERC20PeriodTransferEnforcer", type(ERC20PeriodTransferEnforcer).creationCode);
        _deploy("TimestampEnforcer", type(TimestampEnforcer).creationCode);
        _deploy("LimitedCallsEnforcer", type(LimitedCallsEnforcer).creationCode);
        _deploy("RedeemerEnforcer", type(RedeemerEnforcer).creationCode);
        address breakers = _deploy("BreakerRegistry", type(BreakerRegistry).creationCode);
        _deploy("CircuitBreakerEnforcer", abi.encodePacked(type(CircuitBreakerEnforcer).creationCode, abi.encode(breakers)));
        _deploy("PurposeTagEnforcer", type(PurposeTagEnforcer).creationCode);
        _deploy("VerifiedPayeeEnforcer", type(VerifiedPayeeEnforcer).creationCode);

        address identity = vm.envOr("ERC8004_IDENTITY", address(0));
        address reputation = vm.envOr("ERC8004_REPUTATION", address(0));
        address validation = vm.envOr("ERC8004_VALIDATION", address(0));
        if (identity != address(0) && reputation != address(0)) {
            _deploy(
                "VerifiedPayeeRegistry",
                abi.encodePacked(
                    type(VerifiedPayeeRegistry).creationCode,
                    abi.encode(owner, IERC8004Identity(identity), IERC8004Reputation(reputation))
                )
            );
        }
        if (validation != address(0)) {
            _deploy(
                "EngagementEscrow",
                abi.encodePacked(type(EngagementEscrow).creationCode, abi.encode(tusd8, IERC8004Validation(validation)))
            );
        }
        vm.stopBroadcast();

        vm.serializeUint(json, "chainId", block.chainid);
        vm.serializeAddress(json, "owner", owner);
        vm.serializeBytes32(json, "salt", salt);
        vm.serializeAddress(json, "tUSD8", tusd8);
        vm.serializeUint(json, "block", block.number);
        out = vm.serializeString(json, "commit", vm.envOr("QM_COMMIT", string("unknown")));
        if (vm.isContext(VmSafe.ForgeContext.ScriptDryRun)) {
            console2.log("dry run (no --broadcast): not writing", path);
            return;
        }
        vm.writeJson(out, path);
        console2.log("DelegationManager:", dm);
        console2.log("wrote", path);
    }

    function _deploy(string memory name, bytes memory initCode) internal returns (address addr) {
        addr = vm.computeCreate2Address(salt, keccak256(initCode), CREATE2_DEPLOYER);
        if (addr.code.length == 0) {
            (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, initCode));
            require(ok && addr.code.length > 0, string.concat("CREATE2 failed: ", name));
            console2.log("deployed", name, addr);
        } else {
            console2.log("kept    ", name, addr);
        }
        out = vm.serializeAddress(json, name, addr);
    }
}
