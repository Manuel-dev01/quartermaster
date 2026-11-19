// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import { Test } from "forge-std/Test.sol";
import { Vm } from "forge-std/Vm.sol";
import { PackedUserOperation } from "@account-abstraction/interfaces/PackedUserOperation.sol";

/// Addresses live on Aevum testnet (chain 44005), re-verified 2026-11-16 by scripts/probe-aevum.sh.
library Aevum {
    address internal constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    /// tUSD8's master minter. Only impersonated on a local fork.
    address internal constant TUSD8_MASTER_MINTER = 0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1;
    address internal constant ENTRY_POINT_V07 = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
    address internal constant KERNEL_V31_IMPL = 0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D;
    address internal constant KERNEL_V31_FACTORY = 0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419;
    address internal constant ECDSA_VALIDATOR = 0x845ADb2C711129d4f3966735eD98a9F09fC4cE57;
}

/// The slice of Kernel v3.1 we touch. Matches zerodevapp/kernel tag v3.1 (commit 03f7f5c).
interface IKernel {
    function initialize(
        bytes21 rootValidator,
        address hook,
        bytes calldata validatorData,
        bytes calldata hookData,
        bytes[] calldata initConfig
    ) external;
    function installModule(uint256 moduleType, address module, bytes calldata initData) external payable;
    function isModuleInstalled(uint256 moduleType, address module, bytes calldata additionalContext)
        external
        view
        returns (bool);
    function execute(bytes32 execMode, bytes calldata executionCalldata) external payable;
    function executeFromExecutor(bytes32 execMode, bytes calldata executionCalldata)
        external
        payable
        returns (bytes[] memory returnData);
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
    function accountId() external pure returns (string memory);
}

interface IKernelFactory {
    function createAccount(bytes calldata data, bytes32 salt) external payable returns (address);
    function getAddress(bytes calldata data, bytes32 salt) external view returns (address);
}

interface IEntryPointV07 {
    function handleOps(PackedUserOperation[] calldata ops, address payable beneficiary) external;
    function getUserOpHash(PackedUserOperation calldata userOp) external view returns (bytes32);
    function getNonce(address sender, uint192 key) external view returns (uint256);
    function depositTo(address account) external payable;
}

/// Circle FiatToken v2.2 (tUSD8). Only the functions the spikes need.
interface IFiatTokenV22 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function configureMinter(address minter, uint256 allowance) external returns (bool);
    function mint(address to, uint256 amount) external returns (bool);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}

/// Shared fork helpers: create a real Kernel v3.1 account through the deployed factory, sign for it
/// (UserOps and ERC-1271), and send UserOps by calling EntryPoint.handleOps from an EOA.
abstract contract AevumKernelTest is Test {
    bytes32 internal constant KERNEL_WRAPPER_TYPE_HASH =
        0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83;
    bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    /// ERC-7579 mode for a single call with default (revert-on-failure) exec type.
    bytes32 internal constant MODE_SINGLE_DEFAULT = bytes32(0);
    uint256 internal constant MODULE_TYPE_EXECUTOR = 2;

    IEntryPointV07 internal constant EP = IEntryPointV07(Aevum.ENTRY_POINT_V07);
    IFiatTokenV22 internal constant TUSD8 = IFiatTokenV22(Aevum.TUSD8);

    function _requireAevumFork() internal view {
        require(Aevum.TUSD8.code.length > 0, "Run against `make fork` (or --fork-url https://rpc-test.qday.info)");
    }

    function _kernelInitData(address owner) internal pure returns (bytes memory) {
        bytes21 rootValidator = bytes21(abi.encodePacked(bytes1(0x01), Aevum.ECDSA_VALIDATOR));
        return abi.encodeCall(
            IKernel.initialize, (rootValidator, address(0), abi.encodePacked(owner), hex"", new bytes[](0))
        );
    }

    function _createKernel(address owner, bytes32 salt) internal returns (address account) {
        account = IKernelFactory(Aevum.KERNEL_V31_FACTORY).createAccount(_kernelInitData(owner), salt);
        assertGt(account.code.length, 0, "kernel not deployed");
    }

    /// Kernel wraps every ERC-1271 hash in its own EIP-712 domain ("Kernel", "0.3.1") before the
    /// validator sees it. Signature format: 0x00 (root validator) || r || s || v.
    function _kernelSign1271(uint256 ownerKey, address account, bytes32 hash) internal view returns (bytes memory) {
        bytes32 domainSeparator = keccak256(
            abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256("Kernel"), keccak256("0.3.1"), block.chainid, account)
        );
        bytes32 wrapped = keccak256(
            abi.encodePacked("\x19\x01", domainSeparator, keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, hash)))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, wrapped);
        return abi.encodePacked(bytes1(0x00), r, s, v);
    }

    function _userOp(address sender, bytes memory callData, bytes memory initCode)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        op.sender = sender;
        op.nonce = EP.getNonce(sender, 0); // key 0 = root validator, default mode
        op.initCode = initCode;
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(1_000_000) << 128) | uint256(1_000_000));
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | uint256(1 gwei));
    }

    /// The S1 fallback path: an EOA calls EntryPoint.handleOps directly (no bundler).
    function _sendUserOp(uint256 ownerKey, PackedUserOperation memory op, address relayer)
        internal
        returns (uint256 gasUsed)
    {
        bytes32 userOpHash = EP.getUserOpHash(op);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, userOpHash);
        op.signature = abi.encodePacked(r, s, v);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.recordLogs();
        uint256 g = gasleft();
        vm.prank(relayer, relayer);
        EP.handleOps(ops, payable(relayer));
        gasUsed = g - gasleft();
        _assertUserOpSucceeded();
    }

    /// handleOps doesn't revert when the inner call fails; read UserOperationEvent.success instead.
    function _assertUserOpSucceeded() internal {
        bytes32 topic = keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");
        bytes32 revertTopic = keccak256("UserOperationRevertReason(bytes32,address,uint256,bytes)");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == revertTopic) {
                (, bytes memory reason) = abi.decode(logs[i].data, (uint256, bytes));
                emit log_named_bytes("UserOp revert reason", reason);
            }
            if (logs[i].topics[0] == topic) {
                (, bool success,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                assertTrue(success, "UserOp execution failed");
                seen = true;
            }
        }
        assertTrue(seen, "no UserOperationEvent");
    }

    /// Fork only: mint tUSD8 by impersonating the master minter.
    function _dealTusd8(address to, uint256 amount) internal {
        vm.prank(Aevum.TUSD8_MASTER_MINTER);
        TUSD8.configureMinter(Aevum.TUSD8_MASTER_MINTER, type(uint128).max);
        vm.prank(Aevum.TUSD8_MASTER_MINTER);
        TUSD8.mint(to, amount);
    }

    function _execSingle(address target, uint256 value, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(IKernel.execute, (MODE_SINGLE_DEFAULT, abi.encodePacked(target, value, data)));
    }
}
