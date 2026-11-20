// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { console2 } from "forge-std/console2.sol";
import { PackedUserOperation } from "@account-abstraction/interfaces/PackedUserOperation.sol";
import { Delegation, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { QMBase } from "../utils/QMBase.sol";
import { Aevum, IKernel, IKernelFactory, IEntryPointV07, IFiatTokenV22 } from "../utils/Aevum.sol";
import { ERC8004Deployer } from "../../script/lib/ERC8004Deployer.sol";
import { VerifiedPayeeRegistry } from "../../src/payees/VerifiedPayeeRegistry.sol";
import { IERC8004Identity, IERC8004Reputation } from "../../src/interfaces/IERC8004.sol";
import {
    IERC8004IdentityRegistry,
    IERC8004ReputationRegistry,
    ERC8004WalletProof
} from "../../src/interfaces/IERC8004Registries.sol";

/// Phase 2 against the real chain: the real ERC-8004 registries (Shanghai build) deployed on a fork, a Kernel v3.1
/// treasury (live factory + ECDSA validator) and real tUSD8. A Kernel-signed root grant with the ERC-8004 payee
/// rule pays a verified vendor and refuses ShadyData; Acme binds its Kernel treasury as agentWallet via ERC-1271.
/// Run: forge test --match-path 'test/fork/*' --fork-url https://rpc-test.qday.info
contract Phase2ForkTest is QMBase, ERC8004Deployer {
    bytes32 internal constant KERNEL_WRAPPER_TYPE_HASH =
        0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83;
    IEntryPointV07 internal constant EP = IEntryPointV07(Aevum.ENTRY_POINT_V07);
    IFiatTokenV22 internal constant TUSD8 = IFiatTokenV22(Aevum.TUSD8);

    IERC8004IdentityRegistry internal id8004;
    IERC8004ReputationRegistry internal rep8004;
    address internal relayer;
    address internal vendorOrg;
    address internal reviewer;
    address internal mdWallet;
    uint256 internal mdKey;
    address internal shadyWallet;
    uint256 internal shadyKey;
    uint256 internal mdId;
    uint256 internal shadyId;

    function setUp() public {
        if (Aevum.TUSD8.code.length == 0) {
            vm.skip(true); // needs --fork-url
            return;
        }
        _deployCore();
        relayer = makeAddr("relayer");
        vm.deal(relayer, 1 ether);
        bytes memory init = abi.encodeCall(
            IKernel.initialize,
            (bytes21(abi.encodePacked(bytes1(0x01), Aevum.ECDSA_VALIDATOR)), address(0), abi.encodePacked(cfo), hex"", new bytes[](0))
        );
        realm = IKernelFactory(Aevum.KERNEL_V31_FACTORY).createAccount(init, bytes32(uint256(8004)));
        tUSD = Aevum.TUSD8;
        vm.deal(realm, 1 ether);
        vm.startPrank(Aevum.TUSD8_MASTER_MINTER);
        TUSD8.configureMinter(Aevum.TUSD8_MASTER_MINTER, type(uint128).max);
        TUSD8.mint(realm, 10e6);
        vm.stopPrank();
        _userOp(abi.encodeCall(IKernel.installModule, (2, address(dm), abi.encodePacked(address(0), abi.encode(bytes(""), bytes(""))))));

        ERC8004Set memory s = _deployERC8004();
        id8004 = IERC8004IdentityRegistry(s.identity);
        rep8004 = IERC8004ReputationRegistry(s.reputation);
        payees = new VerifiedPayeeRegistry(curator, IERC8004Identity(s.identity), IERC8004Reputation(s.reputation));

        vendorOrg = makeAddr("vendor-org");
        reviewer = makeAddr("acme-cfo-reviewer");
        (mdWallet, mdKey) = makeAddrAndKey("marketdata-payout");
        (shadyWallet, shadyKey) = makeAddrAndKey("shadydata-payout");
        mdId = _registerEoa("MarketData", mdWallet, mdKey);
        shadyId = _registerEoa("ShadyData", shadyWallet, shadyKey);
        vm.startPrank(reviewer);
        rep8004.giveFeedback(mdId, 92, 0, "quality", "x402", "", "", bytes32(0));
        rep8004.giveFeedback(shadyId, 20, 0, "quality", "x402", "", "", bytes32(0));
        vm.stopPrank();
        address[] memory r = new address[](1);
        r[0] = reviewer;
        vm.prank(curator);
        payees.setReviewers(r, "quality");
        payees.refresh(mdId);
        payees.refresh(shadyId);
    }

    function _registerEoa(string memory name, address wallet, uint256 key) internal returns (uint256 agentId) {
        vm.prank(vendorOrg);
        agentId = id8004.register(string.concat("data:application/json,{\"name\":\"", name, "\"}"));
        uint256 deadline = block.timestamp + 240;
        (uint8 v, bytes32 rr, bytes32 ss) =
            vm.sign(key, ERC8004WalletProof.digest(address(id8004), agentId, wallet, vendorOrg, deadline));
        vm.prank(vendorOrg);
        id8004.setAgentWallet(agentId, wallet, deadline, abi.encodePacked(rr, ss, v));
    }

    function _kernelSign(bytes32 hash) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Kernel"),
                keccak256("0.3.1"),
                block.chainid,
                realm
            )
        );
        bytes32 wrapped =
            keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, hash))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfoKey, wrapped);
        return abi.encodePacked(bytes1(0x00), r, s, v);
    }

    function _rootSignature(Delegation memory d) internal view override returns (bytes memory) {
        return _kernelSign(_typed(d));
    }

    function _userOp(bytes memory callData) internal {
        PackedUserOperation memory op;
        op.sender = realm;
        op.nonce = EP.getNonce(realm, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(250_000) << 128) | uint256(250_000));
        op.preVerificationGas = 60_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfoKey, EP.getUserOpHash(op));
        op.signature = abi.encodePacked(r, s, v);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(relayer, relayer);
        EP.handleOps{ gas: 1_000_000 }(ops, payable(relayer));
        require(IKernel(realm).isModuleInstalled(2, address(dm), ""), "executor not installed");
    }

    function test_fork_erc8004PaymentThroughKernelTreasury() public {
        (address growth, uint256 growthKey) = makeAddrAndKey("growth");
        address research = makeAddr("research");
        Delegation memory root = _rootGrant(growth, 1e6, block.timestamp + 7 days, _cVerifiedPayeeERC8004(70), 1);
        Delegation memory sub = _redelegate(growthKey, root, research, 0.5e6, block.timestamp + 1 days, 2);

        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(_withArgs(_chain(sub, root), abi.encode(mdId), bytes32(0)));
        bytes[] memory calls = new bytes[](1);
        calls[0] = _transferCall(mdWallet, 0.01e6);
        ModeCode[] memory modes = new ModeCode[](1);
        vm.prank(research);
        uint256 g = gasleft();
        dm.redeemDelegations(ctx, modes, calls);
        console2.log("fork: 2-link payment, Kernel treasury, real tUSD8, MODE_ERC8004 gas:", g - gasleft());
        assertEq(TUSD8.balanceOf(mdWallet), 0.01e6);

        assertFalse(_tryRedeem(research, _withArgs(_chain(sub, root), abi.encode(shadyId), bytes32(0)), shadyWallet, 0.01e6));
        assertFalse(_tryRedeem(research, _withArgs(_chain(sub, root), abi.encode(mdId), bytes32(0)), shadyWallet, 0.01e6));
        assertEq(TUSD8.balanceOf(shadyWallet), 0);
    }

    function test_fork_acmeBindsKernelTreasuryViaErc1271() public {
        address acmeOps = makeAddr("acme-ops");
        vm.prank(acmeOps);
        uint256 acmeId = id8004.register("data:application/json,{\"name\":\"Acme\"}");
        uint256 deadline = block.timestamp + 240;
        bytes memory sig = _kernelSign(ERC8004WalletProof.digest(address(id8004), acmeId, realm, acmeOps, deadline));
        vm.prank(acmeOps);
        uint256 g = gasleft();
        id8004.setAgentWallet(acmeId, realm, deadline, sig);
        console2.log("fork: setAgentWallet (Kernel v3.1 ERC-1271 proof) gas:", g - gasleft());
        assertEq(id8004.getAgentWallet(acmeId), realm);
    }
}
