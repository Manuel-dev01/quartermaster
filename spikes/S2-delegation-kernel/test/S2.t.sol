// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { console2 } from "forge-std/console2.sol";
import { AevumKernelTest, IKernel, Aevum } from "spikes-common/AevumKernel.sol";

import { DelegationManager } from "@metamask/delegation-framework/DelegationManager.sol";
import { IDeleGatorCore } from "@metamask/delegation-framework/interfaces/IDeleGatorCore.sol";
import { Delegation, Caveat, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { AllowedTargetsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedTargetsEnforcer.sol";
import { AllowedMethodsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedMethodsEnforcer.sol";
import { ERC20TransferAmountEnforcer } from
    "@metamask/delegation-framework/enforcers/ERC20TransferAmountEnforcer.sol";
import { RedeemerEnforcer } from "@metamask/delegation-framework/enforcers/RedeemerEnforcer.sol";
import { ValueLteEnforcer } from "@metamask/delegation-framework/enforcers/ValueLteEnforcer.sol";
import { TimestampEnforcer } from "@metamask/delegation-framework/enforcers/TimestampEnforcer.sol";

import { KernelDelegationManager } from "../src/KernelDelegationManager.sol";

/// S2: root (Kernel treasury, ERC-1271) → A (EOA) → B (EOA) → [C], redeemed through the
/// DelegationManager installed as a Kernel v3.1 executor; then a disabled root blocks every chain.
contract S2Test is AevumKernelTest {
    bytes32 internal constant ROOT_AUTHORITY = bytes32(type(uint256).max);

    KernelDelegationManager internal dm;
    AllowedTargetsEnforcer internal allowedTargets;
    AllowedMethodsEnforcer internal allowedMethods;
    ERC20TransferAmountEnforcer internal transferAmount;
    RedeemerEnforcer internal redeemer;
    ValueLteEnforcer internal valueLte;
    TimestampEnforcer internal timestamp;

    uint256 internal cfoKey;
    address internal cfo;
    uint256 internal aKey;
    address internal agentA;
    uint256 internal bKey;
    address internal agentB;
    uint256 internal cKey;
    address internal agentC;
    address internal relayer;
    address internal vendor;
    address internal treasury;

    function setUp() public {
        _requireAevumFork();
        (cfo, cfoKey) = makeAddrAndKey("cfo");
        (agentA, aKey) = makeAddrAndKey("growth-agent");
        (agentB, bKey) = makeAddrAndKey("research-agent");
        (agentC, cKey) = makeAddrAndKey("external-translator");
        relayer = makeAddr("relayer");
        vendor = makeAddr("vendor");

        dm = new KernelDelegationManager(makeAddr("dm-owner"));
        allowedTargets = new AllowedTargetsEnforcer();
        allowedMethods = new AllowedMethodsEnforcer();
        transferAmount = new ERC20TransferAmountEnforcer();
        redeemer = new RedeemerEnforcer();
        valueLte = new ValueLteEnforcer();
        timestamp = new TimestampEnforcer();

        treasury = _createKernel(cfo, bytes32(uint256(1)));
        vm.deal(treasury, 1 ether); // UserOp prefund
        vm.deal(relayer, 1 ether);
        _dealTusd8(treasury, 100e6);
    }

    // ---------------------------------------------------------------- interface compatibility

    function test_S2_selectorMatch() public {
        bytes4 dfw = IDeleGatorCore.executeFromExecutor.selector;
        bytes4 kernel = IKernel.executeFromExecutor.selector;
        assertEq(dfw, kernel, "selector mismatch");
        assertEq(dfw, bytes4(keccak256("executeFromExecutor(bytes32,bytes)")));
        console2.log("executeFromExecutor selector:");
        console2.logBytes4(dfw);
        // Deployed Kernel v3.1 impl answers it (reverts InvalidExecutor for a non-executor caller).
        vm.expectRevert(bytes4(keccak256("InvalidExecutor()")));
        IKernel(treasury).executeFromExecutor(MODE_SINGLE_DEFAULT, "");
        assertEq(IKernel(treasury).accountId(), "kernel.advanced.v0.3.1");
    }

    function test_S2_stockDelegationManagerCannotBeInstalled() public {
        DelegationManager stock = new DelegationManager(makeAddr("dm-owner"));
        vm.prank(Aevum.ENTRY_POINT_V07);
        vm.expectRevert(); // onInstall(bytes) doesn't exist on the stock manager
        IKernel(treasury).installModule(MODULE_TYPE_EXECUTOR, address(stock), _executorInitData());
    }

    function test_S2_installExecutorViaUserOp() public {
        uint256 gasUsed = _installDm();
        assertTrue(IKernel(treasury).isModuleInstalled(MODULE_TYPE_EXECUTOR, address(dm), ""));
        console2.log("installModule(executor) UserOp via handleOps, gas:", gasUsed);
    }

    function test_S2_rootDelegationSignedViaERC1271() public {
        Delegation memory root = _rootDelegation(agentA, 10e6);
        bytes32 typedDataHash = _typedDataHash(root);
        assertEq(IKernel(treasury).isValidSignature(typedDataHash, root.signature), bytes4(0x1626ba7e));
        // A signature from anyone but the root validator's owner must not pass.
        bytes memory forged = _kernelSign1271(aKey, treasury, typedDataHash);
        assertEq(IKernel(treasury).isValidSignature(typedDataHash, forged), bytes4(0xffffffff));
    }

    // ---------------------------------------------------------------- redemption

    function test_S2_redeemRootAB_movesTusd8() public {
        _installDm();
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 2e6);

        uint256 before = TUSD8.balanceOf(vendor);
        uint256 gasUsed = _redeemAs(agentB, _chain2(ab, root), vendor, 1e6);
        assertEq(TUSD8.balanceOf(vendor) - before, 1e6, "vendor not paid");
        assertEq(TUSD8.balanceOf(treasury), 99e6, "treasury not debited");
        console2.log("redeem 2-link chain (root->A->B), 6 caveats, gas:", gasUsed);
    }

    function test_S2_childCapIsEnforcedEvenUnderParentCap() public {
        _installDm();
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 2e6);
        _redeemAs(agentB, _chain2(ab, root), vendor, 1.5e6);
        // 1.5 + 0.6 > 2 (child cap), though still < 10 (parent cap)
        vm.expectRevert(bytes("ERC20TransferAmountEnforcer:allowance-exceeded"));
        _redeemAs(agentB, _chain2(ab, root), vendor, 0.6e6);
    }

    function test_S2_nonRedeemerCannotUseChain() public {
        _installDm();
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 2e6);
        vm.expectRevert(); // InvalidDelegate: msg.sender isn't the leaf delegate
        _redeemAs(agentC, _chain2(ab, root), vendor, 1e6);
    }

    function test_S2_disableRoot_killsBranch() public {
        _installDm();
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 2e6);
        _redeemAs(agentB, _chain2(ab, root), vendor, 1e6);

        // The treasury (Kernel) disables the root through a UserOp (EOA → EntryPoint.handleOps).
        uint256 gasUsed =
            _sendUserOp(cfoKey, _userOp(treasury, _execSingle(address(dm), 0, abi.encodeCall(dm.disableDelegation, (root))), ""), relayer);
        console2.log("disableDelegation(root) UserOp gas:", gasUsed);
        assertTrue(dm.disabledDelegations(dm.getDelegationHash(root)));

        vm.expectRevert(bytes4(keccak256("CannotUseADisabledDelegation()")));
        _redeemAs(agentB, _chain2(ab, root), vendor, 1e6);

        // A can no longer use the root directly either.
        Delegation[] memory onlyRoot = new Delegation[](1);
        onlyRoot[0] = root;
        vm.expectRevert(bytes4(keccak256("CannotUseADisabledDelegation()")));
        _redeemAs(agentA, onlyRoot, vendor, 1e6);
    }

    function test_S2_disableMiddleLink_onlyKillsSubtree() public {
        _installDm();
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 2e6);
        vm.prank(agentA);
        dm.disableDelegation(ab);
        vm.expectRevert(bytes4(keccak256("CannotUseADisabledDelegation()")));
        _redeemAs(agentB, _chain2(ab, root), vendor, 1e6);
        // A's own authority is intact.
        Delegation[] memory onlyRoot = new Delegation[](1);
        onlyRoot[0] = root;
        _redeemAs(agentA, onlyRoot, vendor, 1e6);
        assertEq(TUSD8.balanceOf(vendor), 1e6);
    }

    function test_S2_threeLinkChain_gas() public {
        _installDm();
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 5e6);
        Caveat[] memory c = new Caveat[](2);
        c[0] = Caveat(address(transferAmount), abi.encodePacked(Aevum.TUSD8, uint256(1e6)), "");
        c[1] = Caveat(address(redeemer), abi.encodePacked(agentC), "");
        Delegation memory bc = Delegation(agentC, agentB, dm.getDelegationHash(ab), c, 3, "");
        bc.signature = _eoaSign(bKey, bc);

        Delegation[] memory chain = new Delegation[](3);
        (chain[0], chain[1], chain[2]) = (bc, ab, root);
        uint256 gasUsed = _redeemAs(agentC, chain, vendor, 0.25e6);
        console2.log("redeem 3-link chain (root->A->B->C), 8 caveats, gas:", gasUsed);
        assertEq(TUSD8.balanceOf(vendor), 0.25e6);

        vm.expectRevert(bytes("ERC20TransferAmountEnforcer:allowance-exceeded"));
        _redeemAs(agentC, chain, vendor, 0.76e6);
    }

    function test_S2_methodAndTargetCaveats() public {
        _installDm();
        // A redeems the root directly, so the root's caveats run first (hooks run leaf → root).
        Delegation[] memory chain = new Delegation[](1);
        chain[0] = _rootDelegation(agentA, 10e6);
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(chain);
        ModeCode[] memory modes = new ModeCode[](1);
        bytes[] memory calls = new bytes[](1);

        // approve() is not an allowed method
        calls[0] = abi.encodePacked(Aevum.TUSD8, uint256(0), abi.encodeWithSignature("approve(address,uint256)", agentA, 1e6));
        vm.prank(agentA);
        vm.expectRevert(bytes("AllowedMethodsEnforcer:method-not-allowed"));
        dm.redeemDelegations(ctx, modes, calls);

        // any other target is refused
        calls[0] = abi.encodePacked(address(dm), uint256(0), abi.encodeWithSignature("transfer(address,uint256)", vendor, 1));
        vm.prank(agentA);
        vm.expectRevert(bytes("AllowedTargetsEnforcer:target-address-not-allowed"));
        dm.redeemDelegations(ctx, modes, calls);

        // and a sub-delegate's payment to the wrong token contract dies at its own (leaf) caveat
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 2e6);
        ctx[0] = abi.encode(_chain2(ab, root));
        vm.prank(agentB);
        vm.expectRevert(bytes("ERC20TransferAmountEnforcer:invalid-contract"));
        dm.redeemDelegations(ctx, modes, calls);
    }

    function test_S2_expiredChildLinkBlocksRedemption() public {
        _installDm();
        (Delegation memory root, Delegation memory ab) = _chainAB(10e6, 2e6);
        vm.warp(block.timestamp + 1 days + 1);
        vm.expectRevert(bytes("TimestampEnforcer:expired-delegation"));
        _redeemAs(agentB, _chain2(ab, root), vendor, 1e6);
    }

    // ---------------------------------------------------------------- helpers

    function _executorInitData() internal pure returns (bytes memory) {
        // hook (20 bytes, 0 = none) || abi.encode(executorData, hookData)
        return abi.encodePacked(address(0), abi.encode(bytes(""), bytes("")));
    }

    function _installDm() internal returns (uint256 gasUsed) {
        bytes memory callData =
            abi.encodeCall(IKernel.installModule, (MODULE_TYPE_EXECUTOR, address(dm), _executorInitData()));
        gasUsed = _sendUserOp(cfoKey, _userOp(treasury, callData, ""), relayer);
    }

    function _rootDelegation(address delegate, uint256 cap) internal view returns (Delegation memory d) {
        Caveat[] memory c = new Caveat[](4);
        c[0] = Caveat(address(allowedTargets), abi.encodePacked(Aevum.TUSD8), "");
        c[1] = Caveat(address(allowedMethods), abi.encodePacked(bytes4(keccak256("transfer(address,uint256)"))), "");
        c[2] = Caveat(address(valueLte), abi.encode(uint256(0)), "");
        c[3] = Caveat(address(transferAmount), abi.encodePacked(Aevum.TUSD8, cap), "");
        d = Delegation(delegate, treasury, ROOT_AUTHORITY, c, 1, "");
        d.signature = _kernelSign1271(cfoKey, treasury, _typedDataHash(d));
    }

    function _chainAB(uint256 rootCap, uint256 childCap)
        internal
        view
        returns (Delegation memory root, Delegation memory ab)
    {
        root = _rootDelegation(agentA, rootCap);
        Caveat[] memory c = new Caveat[](2);
        c[0] = Caveat(address(transferAmount), abi.encodePacked(Aevum.TUSD8, childCap), "");
        c[1] = Caveat(address(timestamp), abi.encodePacked(uint128(0), uint128(block.timestamp + 1 days)), "");
        ab = Delegation(agentB, agentA, dm.getDelegationHash(root), c, 2, "");
        ab.signature = _eoaSign(aKey, ab);
    }

    function _chain2(Delegation memory leaf, Delegation memory root) internal pure returns (Delegation[] memory ds) {
        ds = new Delegation[](2);
        (ds[0], ds[1]) = (leaf, root);
    }

    function _typedDataHash(Delegation memory d) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", dm.getDomainHash(), dm.getDelegationHash(d)));
    }

    function _eoaSign(uint256 key, Delegation memory d) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _typedDataHash(d));
        return abi.encodePacked(r, s, v);
    }

    function _redeemAs(address who, Delegation[] memory chain, address to, uint256 amount)
        internal
        returns (uint256 gasUsed)
    {
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(chain);
        ModeCode[] memory modes = new ModeCode[](1); // single call, default exec type
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodePacked(Aevum.TUSD8, uint256(0), abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        vm.prank(who);
        uint256 g = gasleft();
        dm.redeemDelegations(ctx, modes, calls);
        gasUsed = g - gasleft();
    }
}
