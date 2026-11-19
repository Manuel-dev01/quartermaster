// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { PackedUserOperation } from "@account-abstraction/interfaces/PackedUserOperation.sol";

import { Delegation, Caveat, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { AllowedTargetsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedTargetsEnforcer.sol";
import { AllowedMethodsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedMethodsEnforcer.sol";
import { ERC20TransferAmountEnforcer } from
    "@metamask/delegation-framework/enforcers/ERC20TransferAmountEnforcer.sol";
import { RedeemerEnforcer } from "@metamask/delegation-framework/enforcers/RedeemerEnforcer.sol";
import { ValueLteEnforcer } from "@metamask/delegation-framework/enforcers/ValueLteEnforcer.sol";
import { TimestampEnforcer } from "@metamask/delegation-framework/enforcers/TimestampEnforcer.sol";

import { Aevum, IKernel, IKernelFactory, IEntryPointV07, IFiatTokenV22 } from "spikes-common/AevumKernel.sol";
import { KernelDelegationManager } from "s2/KernelDelegationManager.sol";
import { IDelegationManager } from "@metamask/delegation-framework/interfaces/IDelegationManager.sol";
import { KeccakLoop, WotsPlus, WotsVerifier } from "../src/CounterProbes.sol";

/// S5 on real Aevum. One run, all from the broadcaster account (it plays CFO/Kernel owner and leaf redeemer):
///  1. deploy KernelDelegationManager + 6 stock enforcers + the two counter probes
///  2. create a Kernel v3.1 treasury (factory, no meta-factory), fund it with 0.05 tUSD8 + 0.01 tQDAY
///  3. UserOp via EntryPoint.handleOps (no bundler): install the manager as an executor
///  4. redeem a 3-link chain treasury → A → X → broadcaster, moving 0.001 tUSD8
///  5. UserOp: disable the root; write the calldata of a now-doomed redemption for a "blocked" tx
///  6. probes: 1,000 chained keccaks, a WOTS+ verify, and (opt-in) a larger keccak count
/// A and X are fresh random keys that exist only in this run's memory and only ever sign off-chain.
///
/// Env (all optional): S5_VENDOR (payee, default broadcaster), S5_KECCAK_PROBE (extra loop size, default 0)
contract S5Aevum is Script {
    bytes32 internal constant ROOT_AUTHORITY = bytes32(type(uint256).max);
    bytes32 internal constant KERNEL_WRAPPER_TYPE_HASH =
        0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83;
    uint256 internal constant SECP256K1_N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    IEntryPointV07 internal constant EP = IEntryPointV07(Aevum.ENTRY_POINT_V07);
    IFiatTokenV22 internal constant TUSD8 = IFiatTokenV22(Aevum.TUSD8);

    struct Enforcers {
        address allowedTargets;
        address allowedMethods;
        address valueLte;
        address transferAmount;
        address redeemer;
        address timestamp;
    }

    address internal me;
    address internal treasury;
    KernelDelegationManager internal dm;
    Enforcers internal e;

    KeccakLoop internal loop;
    WotsVerifier internal wots;
    address internal vendor;

    function run() external {
        require(Aevum.TUSD8.code.length > 0, "not an Aevum chain or fork");
        vendor = vm.envOr("S5_VENDOR", address(0));
        uint256 extraProbe = vm.envOr("S5_KECCAK_PROBE", uint256(0));

        vm.startBroadcast();
        (, me,) = vm.readCallers();
        if (vendor == address(0)) vendor = me;
        require(TUSD8.balanceOf(me) >= 0.05e6, "broadcaster needs >= 0.05 tUSD8 (Discord /faucet)");

        _deploy(); // 1
        _treasury(); // 2
        // 3. install executor (UserOp, EOA → handleOps)
        _userOp(abi.encodeCall(IKernel.installModule, (2, address(dm), abi.encodePacked(address(0), abi.encode(bytes(""), bytes(""))))));
        require(IKernel(treasury).isModuleInstalled(2, address(dm), ""), "executor not installed");
        Delegation[] memory chain = _redeemThreeLinks(); // 4
        bytes memory doomed = _revokeRoot(chain); // 5
        _probes(extraProbe); // 6
        vm.stopBroadcast();
        _writeResults(chain, doomed);
    }

    function _deploy() internal {
        dm = new KernelDelegationManager(me);
        e = Enforcers(
            address(new AllowedTargetsEnforcer()),
            address(new AllowedMethodsEnforcer()),
            address(new ValueLteEnforcer()),
            address(new ERC20TransferAmountEnforcer()),
            address(new RedeemerEnforcer()),
            address(new TimestampEnforcer())
        );
        loop = new KeccakLoop();
        wots = new WotsVerifier();
    }

    function _treasury() internal {
        bytes memory init = abi.encodeCall(
            IKernel.initialize,
            (bytes21(abi.encodePacked(bytes1(0x01), Aevum.ECDSA_VALIDATOR)), address(0), abi.encodePacked(me), hex"", new bytes[](0))
        );
        treasury = IKernelFactory(Aevum.KERNEL_V31_FACTORY).createAccount(init, bytes32(block.timestamp));
        (bool ok,) = treasury.call{ value: 0.01 ether }("");
        require(ok, "fund treasury gas");
        TUSD8.transfer(treasury, 0.05e6);
    }

    function _redeemThreeLinks() internal returns (Delegation[] memory chain) {
        uint256 aKey = (vm.randomUint() % (SECP256K1_N - 1)) + 1;
        uint256 xKey = (vm.randomUint() % (SECP256K1_N - 1)) + 1;
        chain = _buildChain(vm.addr(aKey), aKey, vm.addr(xKey), xKey);
        (bool ok,) = address(dm).call(_redeemCalldata(chain, vendor, 1000)); // 0.001 tUSD8
        require(ok, "3-link redemption failed");
    }

    /// Revoke the root; returns the calldata of the same redemption, which must now revert on-chain.
    function _revokeRoot(Delegation[] memory chain) internal returns (bytes memory doomed) {
        _userOp(_execSingle(address(dm), abi.encodeCall(dm.disableDelegation, (chain[2]))));
        require(dm.disabledDelegations(dm.getDelegationHash(chain[2])), "root not disabled");
        doomed = _redeemCalldata(chain, vendor, 1000);
    }

    function _probes(uint256 extraProbe) internal {
        loop.run(1000);
        bytes32 skSeed = bytes32(vm.randomUint());
        bytes32 pubSeed = keccak256(abi.encode(skSeed, "pub"));
        bytes32 message = keccak256(abi.encode("Quartermaster root grant", treasury, block.chainid));
        bytes32 pkHash = WotsPlus.publicKeyHash(skSeed, pubSeed);
        require(wots.verifyAndSeal(pkHash, pubSeed, message, WotsPlus.sign(skSeed, pubSeed, message)), "wots");
        if (extraProbe > 0) loop.run(extraProbe);
    }

    function _writeResults(Delegation[] memory chain, bytes memory doomed) internal {
        string memory j = "s5";
        vm.serializeAddress(j, "delegationManager", address(dm));
        vm.serializeAddress(j, "treasury", treasury);
        vm.serializeAddress(j, "keccakLoop", address(loop));
        vm.serializeAddress(j, "wotsVerifier", address(wots));
        vm.serializeAddress(j, "allowedTargets", e.allowedTargets);
        vm.serializeAddress(j, "allowedMethods", e.allowedMethods);
        vm.serializeAddress(j, "valueLte", e.valueLte);
        vm.serializeAddress(j, "erc20TransferAmount", e.transferAmount);
        vm.serializeAddress(j, "redeemer", e.redeemer);
        vm.serializeAddress(j, "timestamp", e.timestamp);
        vm.serializeBytes32(j, "rootDelegationHash", dm.getDelegationHash(chain[2]));
        string memory out = vm.serializeBytes(j, "blockedRedeemCalldata", doomed);
        vm.writeJson(out, string.concat("./results/s5-", vm.toString(block.chainid), ".json"));
        console2.log("Wrote results/s5-<chainid>.json. DelegationManager:", address(dm));
    }

    // ------------------------------------------------------------------ helpers

    function _buildChain(address a, uint256 aKey, address x, uint256 xKey) internal returns (Delegation[] memory chain) {
        Caveat[] memory rc = new Caveat[](5);
        rc[0] = Caveat(e.allowedTargets, abi.encodePacked(Aevum.TUSD8), "");
        rc[1] = Caveat(e.allowedMethods, abi.encodePacked(bytes4(keccak256("transfer(address,uint256)"))), "");
        rc[2] = Caveat(e.valueLte, abi.encode(uint256(0)), "");
        rc[3] = Caveat(e.transferAmount, abi.encodePacked(Aevum.TUSD8, uint256(0.02e6)), "");
        rc[4] = Caveat(e.timestamp, abi.encodePacked(uint128(0), uint128(block.timestamp + 1 hours)), "");
        Delegation memory root = Delegation(a, treasury, ROOT_AUTHORITY, rc, block.timestamp, "");
        root.signature = _kernelSign(_typed(root));

        Caveat[] memory ac = new Caveat[](1);
        ac[0] = Caveat(e.transferAmount, abi.encodePacked(Aevum.TUSD8, uint256(0.01e6)), "");
        Delegation memory ax = Delegation(x, a, dm.getDelegationHash(root), ac, 1, "");
        ax.signature = _eoaSign(aKey, _typed(ax));

        Caveat[] memory xc = new Caveat[](2);
        xc[0] = Caveat(e.transferAmount, abi.encodePacked(Aevum.TUSD8, uint256(0.005e6)), "");
        xc[1] = Caveat(e.redeemer, abi.encodePacked(me), "");
        Delegation memory xb = Delegation(me, x, dm.getDelegationHash(ax), xc, 2, "");
        xb.signature = _eoaSign(xKey, _typed(xb));

        chain = new Delegation[](3);
        (chain[0], chain[1], chain[2]) = (xb, ax, root);
    }

    function _redeemCalldata(Delegation[] memory chain, address to, uint256 amount) internal pure returns (bytes memory) {
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(chain);
        ModeCode[] memory modes = new ModeCode[](1);
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodePacked(Aevum.TUSD8, uint256(0), abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        return abi.encodeCall(IDelegationManager.redeemDelegations, (ctx, modes, calls));
    }

    function _typed(Delegation memory d) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", dm.getDomainHash(), dm.getDelegationHash(d)));
    }

    function _eoaSign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// Kernel ERC-1271: owner signs the hash wrapped in Kernel's own EIP-712 domain; prefix 0x00 = root.
    function _kernelSign(bytes32 hash) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Kernel"),
                keccak256("0.3.1"),
                block.chainid,
                treasury
            )
        );
        bytes32 wrapped =
            keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, hash))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(me, wrapped);
        return abi.encodePacked(bytes1(0x00), r, s, v);
    }

    function _execSingle(address target, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(IKernel.execute, (bytes32(0), abi.encodePacked(target, uint256(0), data)));
    }

    function _userOp(bytes memory callData) internal {
        PackedUserOperation memory op;
        op.sender = treasury;
        op.nonce = EP.getNonce(treasury, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(250_000) << 128) | uint256(250_000)); // verification | call
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(me, EP.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        // Explicit gas: eth_estimateGas under-sizes handleOps (it must cover the op's declared limits, or AA95).
        EP.handleOps{ gas: 1_000_000 }(ops, payable(me));
    }
}
