// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Script } from "forge-std/Script.sol";
import { console2 } from "forge-std/console2.sol";
import { PackedUserOperation } from "@account-abstraction/interfaces/PackedUserOperation.sol";
import { Delegation, Caveat, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { IDelegationManager } from "@metamask/delegation-framework/interfaces/IDelegationManager.sol";
import { KernelDelegationManager } from "../src/delegation/KernelDelegationManager.sol";
import { BreakerRegistry } from "../src/breaker/BreakerRegistry.sol";

interface IKernelG1 {
    function initialize(bytes21, address, bytes calldata, bytes calldata, bytes[] calldata) external;
    function installModule(uint256, address, bytes calldata) external payable;
    function execute(bytes32, bytes calldata) external payable;
    function isModuleInstalled(uint256, address, bytes calldata) external view returns (bool);
}

interface IKernelFactoryG1 {
    function createAccount(bytes calldata, bytes32) external payable returns (address);
}

interface IEntryPointG1 {
    function handleOps(PackedUserOperation[] calldata, address payable) external;
    function getUserOpHash(PackedUserOperation calldata) external view returns (bytes32);
    function getNonce(address, uint192) external view returns (uint256);
}

interface IERC20G1 {
    function transfer(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// Gate G1 on Aevum: grant → redelegate → pay → revoke, plus the refusals, with real txs.
///   phaseA: treasury (Kernel v3.1) + executor + guardian; sign root → Growth → {Research, Translator};
///           PAY1 Research → MarketData. Emits calldata for BLOCKED1 (lookalike payee).
///   phaseB: guardian trips the Research link. Emits BLOCKED2 (Research pays MarketData).
///   phaseC: PAY2 Translator branch → WebResearch (sibling unaffected); CFO revokes the root (UserOp).
///           Emits BLOCKED3 (Translator pays again).
/// Every payment is a single-use leaf delegation to the facilitator relayer (x402 `exact/erc7710` shape).
/// Signers come from keystores passed on the CLI (scripts/g1.sh); addresses from env QM_*.
contract G1 is Script {
    bytes32 internal constant ROOT_AUTHORITY = bytes32(type(uint256).max);
    bytes32 internal constant KERNEL_WRAPPER_TYPE_HASH =
        0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83;
    address internal constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    address internal constant EP = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
    address internal constant KERNEL_FACTORY = 0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419;
    address internal constant ECDSA_VALIDATOR = 0x845ADb2C711129d4f3966735eD98a9F09fC4cE57;
    bytes4 internal constant TRANSFER = 0xa9059cbb;

    // roles
    address internal ops;
    address internal cfo;
    address internal growth;
    address internal research;
    address internal translator;
    address internal relayer;
    address internal guardian;
    address internal marketdata;
    address internal webresearch;
    address internal shady;

    // deployment
    string internal dep;
    KernelDelegationManager internal dm;
    address internal treasury;

    function _load() internal {
        ops = vm.envAddress("QM_OPS");
        cfo = vm.envAddress("QM_CFO");
        growth = vm.envAddress("QM_GROWTH");
        research = vm.envAddress("QM_RESEARCH");
        translator = vm.envAddress("QM_TRANSLATOR");
        relayer = vm.envAddress("QM_RELAYER");
        guardian = vm.envAddress("QM_GUARDIAN");
        marketdata = vm.envAddress("QM_VENDOR_MARKETDATA");
        webresearch = vm.envAddress("QM_VENDOR_WEBRESEARCH");
        shady = vm.envAddress("QM_VENDOR_SHADY");
        dep = vm.readFile(string.concat(vm.projectRoot(), "/../deployments/", vm.toString(block.chainid), ".json"));
        dm = KernelDelegationManager(vm.parseJsonAddress(dep, ".KernelDelegationManager"));
    }

    function _a(string memory name) internal view returns (address) {
        return vm.parseJsonAddress(dep, string.concat(".", name));
    }

    function _evidence(string memory phase) internal view returns (string memory) {
        return string.concat(vm.projectRoot(), "/../docs/evidence/g1-", vm.toString(block.chainid), "-", phase, ".json");
    }

    // ================================================================ phases

    function phaseA() external {
        _load();
        // treasury
        bytes memory init = abi.encodeCall(
            IKernelG1.initialize,
            (bytes21(abi.encodePacked(bytes1(0x01), ECDSA_VALIDATOR)), address(0), abi.encodePacked(cfo), hex"", new bytes[](0))
        );
        vm.startBroadcast(ops);
        treasury = IKernelFactoryG1(KERNEL_FACTORY).createAccount(init, bytes32(vm.envOr("G1_SALT", block.timestamp)));
        (bool ok,) = treasury.call{ value: 0.01 ether }("");
        require(ok, "fund treasury gas");
        require(IERC20G1(TUSD8).transfer(treasury, 0.2e6), "fund treasury tUSD8");
        _topUp(relayer, 0.01 ether);
        _topUp(guardian, 0.005 ether);
        _userOp(abi.encodeCall(IKernelG1.installModule, (2, address(dm), abi.encodePacked(address(0), abi.encode(bytes(""), bytes(""))))));
        _userOp(_exec(_a("BreakerRegistry"), abi.encodeCall(BreakerRegistry.setGuardian, (guardian, true))));
        vm.stopBroadcast();
        require(IKernelG1(treasury).isModuleInstalled(2, address(dm), ""), "executor not installed");

        // grants: off-chain signatures, no gas
        Delegation memory root = _root();
        Delegation memory gr = _sub(root, growth, research, 0.05e6, 1 days, 2);
        Delegation memory gt = _sub(root, growth, translator, 0.03e6, 7 days, 3);

        // PAY1
        bytes32 inv1 = keccak256("x402:marketdata:agent-payments-q4");
        Delegation memory leaf1 = _leafFor(gr, research, inv1, 0.02e6, 11);
        vm.startBroadcast(relayer);
        (ok,) = address(dm).call(_redeemCall(_chain3(leaf1, gr, root), marketdata, 0.01e6, inv1));
        require(ok, "PAY1 failed");
        vm.stopBroadcast();

        // BLOCKED1: a hijacked Research agent paying the lookalike
        bytes32 inv2 = keccak256("x402:shadydata:premium");
        Delegation memory leafShady = _leafFor(gr, research, inv2, 0.02e6, 12);
        bytes memory blocked1 = _redeemCall(_chain3(leafShady, gr, root), shady, 0.01e6, inv2);

        string memory j = "g1a";
        vm.serializeAddress(j, "treasury", treasury);
        vm.serializeBytes(j, "root", abi.encode(root));
        vm.serializeBytes(j, "gr", abi.encode(gr));
        vm.serializeBytes(j, "gt", abi.encode(gt));
        vm.serializeBytes32(j, "rootHash", dm.getDelegationHash(root));
        vm.serializeBytes32(j, "researchLinkHash", dm.getDelegationHash(gr));
        vm.serializeBytes32(j, "translatorLinkHash", dm.getDelegationHash(gt));
        string memory out = vm.serializeBytes(j, "blocked1", blocked1);
        vm.writeJson(out, _evidence("a"));
        console2.log("treasury", treasury);
    }

    function phaseB() external {
        _load();
        string memory a = vm.readFile(_evidence("a"));
        treasury = vm.parseJsonAddress(a, ".treasury");
        Delegation memory root = abi.decode(vm.parseJsonBytes(a, ".root"), (Delegation));
        Delegation memory gr = abi.decode(vm.parseJsonBytes(a, ".gr"), (Delegation));
        vm.startBroadcast(guardian);
        BreakerRegistry(_a("BreakerRegistry")).tripDelegation(
            treasury, dm.getDelegationHash(gr), "watchtower: Research agent tried an unverified payee"
        );
        vm.stopBroadcast();
        bytes32 inv = keccak256("x402:marketdata:followup");
        Delegation memory leaf = _leafFor(gr, research, inv, 0.02e6, 21);
        vm.writeJson(vm.serializeBytes("g1b", "blocked2", _redeemCall(_chain3(leaf, gr, root), marketdata, 0.01e6, inv)), _evidence("b"));
    }

    function phaseC() external {
        _load();
        string memory a = vm.readFile(_evidence("a"));
        treasury = vm.parseJsonAddress(a, ".treasury");
        Delegation memory root = abi.decode(vm.parseJsonBytes(a, ".root"), (Delegation));
        Delegation memory gt = abi.decode(vm.parseJsonBytes(a, ".gt"), (Delegation));

        // PAY2: the sibling branch still works after the Research trip
        bytes32 inv = keccak256("x402:webresearch:x402-adoption");
        Delegation memory leaf = _leafFor(gt, translator, inv, 0.01e6, 31);
        vm.startBroadcast(relayer);
        (bool ok,) = address(dm).call(_redeemCall(_chain3(leaf, gt, root), webresearch, 0.005e6, inv));
        require(ok, "PAY2 failed");
        vm.stopBroadcast();

        // REVOKE: the CFO disables the root; every branch dies
        vm.startBroadcast(ops);
        _userOp(_exec(address(dm), abi.encodeWithSelector(IDelegationManager.disableDelegation.selector, root)));
        vm.stopBroadcast();
        require(dm.disabledDelegations(dm.getDelegationHash(root)), "root not disabled");

        bytes32 inv3 = keccak256("x402:webresearch:after-revoke");
        Delegation memory leaf3 = _leafFor(gt, translator, inv3, 0.01e6, 32);
        vm.writeJson(vm.serializeBytes("g1c", "blocked3", _redeemCall(_chain3(leaf3, gt, root), webresearch, 0.005e6, inv3)), _evidence("c"));
    }

    // ================================================================ building blocks

    function _root() internal view returns (Delegation memory d) {
        Caveat[] memory c = new Caveat[](7);
        c[0] = Caveat(_a("AllowedTargetsEnforcer"), abi.encodePacked(TUSD8), "");
        c[1] = Caveat(_a("AllowedMethodsEnforcer"), abi.encodePacked(TRANSFER), "");
        c[2] = Caveat(_a("ValueLteEnforcer"), abi.encode(uint256(0)), "");
        c[3] = Caveat(_a("ERC20TransferAmountEnforcer"), abi.encodePacked(TUSD8, uint256(0.15e6)), "");
        c[4] = Caveat(_a("TimestampEnforcer"), abi.encodePacked(uint128(0), uint128(block.timestamp + 30 days)), "");
        c[5] = Caveat(_a("CircuitBreakerEnforcer"), abi.encodePacked(treasury), "");
        c[6] = Caveat(
            _a("VerifiedPayeeEnforcer"), abi.encode(uint8(2), address(0), _merkleRoot(), uint8(0), uint64(0), uint40(0)), ""
        );
        d = Delegation(growth, treasury, ROOT_AUTHORITY, c, uint256(keccak256(abi.encode(treasury, "root"))), "");
        d.signature = _kernelSign(_typed(d));
    }

    function _sub(Delegation memory parent, address signer, address delegate, uint256 cap, uint256 life, uint256 salt)
        internal
        view
        returns (Delegation memory d)
    {
        Caveat[] memory c = new Caveat[](3);
        c[0] = Caveat(_a("ERC20TransferAmountEnforcer"), abi.encodePacked(TUSD8, cap), "");
        c[1] = Caveat(_a("TimestampEnforcer"), abi.encodePacked(uint128(0), uint128(block.timestamp + life)), "");
        c[2] = Caveat(_a("CircuitBreakerEnforcer"), abi.encodePacked(treasury), "");
        d = Delegation(delegate, signer, dm.getDelegationHash(parent), c, salt, "");
        d.signature = _eoaSign(signer, _typed(d));
    }

    /// The single-use payment delegation an agent hands the facilitator for one x402 purchase.
    function _leafFor(Delegation memory parent, address signer, bytes32 invoice, uint256 cap, uint256 salt)
        internal
        view
        returns (Delegation memory d)
    {
        Caveat[] memory c = new Caveat[](5);
        c[0] = Caveat(_a("ERC20TransferAmountEnforcer"), abi.encodePacked(TUSD8, cap), "");
        c[1] = Caveat(_a("RedeemerEnforcer"), abi.encodePacked(relayer), "");
        c[2] = Caveat(_a("LimitedCallsEnforcer"), abi.encode(uint256(1)), "");
        c[3] = Caveat(_a("PurposeTagEnforcer"), abi.encodePacked(invoice), "");
        c[4] = Caveat(_a("CircuitBreakerEnforcer"), abi.encodePacked(treasury), "");
        d = Delegation(relayer, signer, dm.getDelegationHash(parent), c, salt, "");
        d.signature = _eoaSign(signer, _typed(d));
    }

    function _chain3(Delegation memory leaf, Delegation memory mid, Delegation memory root)
        internal
        pure
        returns (Delegation[] memory c)
    {
        c = new Delegation[](3);
        (c[0], c[1], c[2]) = (leaf, mid, root);
    }

    function _redeemCall(Delegation[] memory chain, address to, uint256 amount, bytes32 invoice)
        internal
        view
        returns (bytes memory)
    {
        // redeemer-supplied args: the payee's Merkle proof on the root, the purpose on the leaf
        chain[2].caveats[6].args = _proofFor(to);
        chain[0].caveats[3].args = abi.encode(invoice);
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(chain);
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodePacked(TUSD8, uint256(0), abi.encodeWithSelector(TRANSFER, to, amount));
        return abi.encodeCall(IDelegationManager.redeemDelegations, (ctx, new ModeCode[](1), calls));
    }

    function _leaf(address a) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(a))));
    }

    function _merkleRoot() internal view returns (bytes32) {
        (bytes32 x, bytes32 y) = (_leaf(marketdata), _leaf(webresearch));
        return x < y ? keccak256(abi.encodePacked(x, y)) : keccak256(abi.encodePacked(y, x));
    }

    function _proofFor(address payee) internal view returns (bytes memory) {
        bytes32[] memory p = new bytes32[](1);
        p[0] = payee == marketdata ? _leaf(webresearch) : _leaf(marketdata);
        return abi.encode(p);
    }

    function _typed(Delegation memory d) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", dm.getDomainHash(), dm.getDelegationHash(d)));
    }

    function _eoaSign(address signer, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signer, digest);
        return abi.encodePacked(r, s, v);
    }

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
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfo, wrapped);
        return abi.encodePacked(bytes1(0x00), r, s, v);
    }

    function _exec(address target, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(IKernelG1.execute, (bytes32(0), abi.encodePacked(target, uint256(0), data)));
    }

    /// Root-validator UserOp, sent by the current broadcaster straight to EntryPoint.handleOps (ADR-001 fallback).
    function _userOp(bytes memory callData) internal {
        PackedUserOperation memory op;
        op.sender = treasury;
        op.nonce = IEntryPointG1(EP).getNonce(treasury, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(250_000) << 128) | uint256(250_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfo, IEntryPointG1(EP).getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        PackedUserOperation[] memory ops_ = new PackedUserOperation[](1);
        ops_[0] = op;
        // explicit gas: eth_estimateGas under-sizes handleOps (AA95), see docs/AEVUM_REFERENCE.md
        IEntryPointG1(EP).handleOps{ gas: 1_000_000 }(ops_, payable(ops));
    }

    function _topUp(address who, uint256 amount) internal {
        if (who.balance < amount) {
            (bool ok,) = who.call{ value: amount - who.balance }("");
            require(ok, "top-up failed");
        }
    }
}
