// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { PackedUserOperation } from "@account-abstraction/interfaces/PackedUserOperation.sol";

interface IOwnable2 {
    function owner() external view returns (address);
    function pendingOwner() external view returns (address);
    function transferOwnership(address) external;
    function acceptOwnership() external;
}

interface IKernelHO {
    function execute(bytes32, bytes calldata) external payable;
}

interface IEntryPointHO {
    function handleOps(PackedUserOperation[] calldata, address payable) external;
    function getUserOpHash(PackedUserOperation calldata) external view returns (bytes32);
    function getNonce(address, uint192) external view returns (uint256);
}

/// Hands the admin powers of the live contracts from the deployer EOA (qm-ops) to the treasury (Kernel v3.1, root
/// owner qm-cfo), so pausing the DelegationManager, curating reviewers or upgrading the ERC-8004 proxies takes a
/// treasury UserOp signed by the CFO instead of a hot key.
///   - KernelDelegationManager, VerifiedPayeeRegistry: Ownable2Step → transferOwnership, then the treasury accepts
///     (one root-validator UserOp each, sent by qm-ops straight to EntryPoint.handleOps with explicit gas).
///   - ERC-8004 Identity / Reputation / Validation proxies: Ownable → transferOwnership (takes effect at once).
/// Idempotent: skips anything the treasury already owns. Env: QM_TREASURY, QM_OPS, QM_CFO.
/// forge script script/HandOverOwnership.s.sol --rpc-url <rpc> --broadcast --legacy --slow --sender $QM_OPS <qm-ops and qm-cfo keystores>
contract HandOverOwnership is Script {
    address internal constant EP = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;

    address internal treasury;
    address internal ops;
    address internal cfo;

    function run() external {
        require(block.chainid == 44005 || block.chainid == 440050, "Aevum or its fork only");
        treasury = vm.envAddress("QM_TREASURY");
        ops = vm.envAddress("QM_OPS");
        cfo = vm.envAddress("QM_CFO");
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/../deployments/44005.json"));
        address[2] memory twoStep =
            [vm.parseJsonAddress(json, ".KernelDelegationManager"), vm.parseJsonAddress(json, ".VerifiedPayeeRegistry")];
        address[3] memory plain = [
            vm.parseJsonAddress(json, ".ERC8004IdentityRegistry"),
            vm.parseJsonAddress(json, ".ERC8004ReputationRegistry"),
            vm.parseJsonAddress(json, ".ERC8004ValidationRegistry")
        ];

        vm.startBroadcast(ops);
        for (uint256 i; i < twoStep.length; i++) {
            IOwnable2 c = IOwnable2(twoStep[i]);
            if (c.owner() == treasury) continue;
            require(c.owner() == ops, "owner is neither qm-ops nor the treasury");
            if (c.pendingOwner() != treasury) c.transferOwnership(treasury);
            _userOp(abi.encodeCall(IKernelHO.execute, (bytes32(0), abi.encodePacked(address(c), uint256(0), abi.encodeCall(IOwnable2.acceptOwnership, ())))));
        }
        for (uint256 i; i < plain.length; i++) {
            IOwnable2 c = IOwnable2(plain[i]);
            if (c.owner() == treasury) continue;
            require(c.owner() == ops, "owner is neither qm-ops nor the treasury");
            c.transferOwnership(treasury);
        }
        vm.stopBroadcast();

        for (uint256 i; i < twoStep.length; i++) console2.log("owner", twoStep[i], IOwnable2(twoStep[i]).owner());
        for (uint256 i; i < plain.length; i++) console2.log("owner", plain[i], IOwnable2(plain[i]).owner());
        for (uint256 i; i < twoStep.length; i++) require(IOwnable2(twoStep[i]).owner() == treasury, "hand-over incomplete");
        for (uint256 i; i < plain.length; i++) require(IOwnable2(plain[i]).owner() == treasury, "hand-over incomplete");
    }

    /// Root-validator UserOp from the treasury (raw ECDSA by qm-cfo over the userOpHash), sent by qm-ops to
    /// EntryPoint.handleOps with explicit gas (eth_estimateGas under-sizes handleOps on Aevum: AA95).
    function _userOp(bytes memory callData) internal {
        PackedUserOperation memory op;
        op.sender = treasury;
        op.nonce = IEntryPointHO(EP).getNonce(treasury, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(250_000) << 128) | uint256(250_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfo, IEntryPointHO(EP).getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        PackedUserOperation[] memory ops_ = new PackedUserOperation[](1);
        ops_[0] = op;
        IEntryPointHO(EP).handleOps{ gas: 1_000_000 }(ops_, payable(ops));
    }
}
