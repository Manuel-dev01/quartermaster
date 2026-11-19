// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Vm } from "forge-std/Vm.sol";
import { console2 } from "forge-std/console2.sol";
import { PackedUserOperation } from "@account-abstraction/interfaces/PackedUserOperation.sol";
import { Delegation, Caveat } from "@metamask/delegation-framework/utils/Types.sol";
import { QMBase } from "../utils/QMBase.sol";
import { Aevum, IKernel, IKernelFactory, IEntryPointV07, IFiatTokenV22 } from "../utils/Aevum.sol";
import { BreakerRegistry } from "../../src/breaker/BreakerRegistry.sol";
import { EngagementEscrow } from "../../src/escrow/EngagementEscrow.sol";
import { IERC8004Validation } from "../../src/interfaces/IERC8004.sol";
import { MockValidation } from "../utils/Mocks.sol";

/// The Phase 1 stack against the real chain: Kernel v3.1 treasury (live factory + ECDSA validator), real tUSD8,
/// EntryPoint v0.7. Run: forge test --match-path 'test/fork/*' --fork-url https://rpc-test.qday.info
contract Phase1ForkTest is QMBase {
    bytes32 internal constant KERNEL_WRAPPER_TYPE_HASH =
        0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83;
    IEntryPointV07 internal constant EP = IEntryPointV07(Aevum.ENTRY_POINT_V07);
    IFiatTokenV22 internal constant TUSD8 = IFiatTokenV22(Aevum.TUSD8);

    uint256 internal growthKey;
    address internal growth;
    uint256 internal researchKey;
    address internal research;
    address internal facilitator;
    address internal relayer;
    address internal marketdata;
    address internal shady;
    address internal webresearch;

    function setUp() public {
        if (Aevum.TUSD8.code.length == 0) {
            vm.skip(true); // needs --fork-url
            return;
        }
        _deployCore();
        (growth, growthKey) = makeAddrAndKey("growth");
        (research, researchKey) = makeAddrAndKey("research");
        facilitator = makeAddr("facilitator");
        relayer = makeAddr("relayer");
        marketdata = makeAddr("marketdata-wallet");
        shady = makeAddr("shadydata-lookalike");
        webresearch = makeAddr("webresearch-wallet");
        vm.deal(relayer, 1 ether);

        // Kernel v3.1 treasury through the live factory, CFO as root (ECDSA validator)
        bytes memory init = abi.encodeCall(
            IKernel.initialize,
            (bytes21(abi.encodePacked(bytes1(0x01), Aevum.ECDSA_VALIDATOR)), address(0), abi.encodePacked(cfo), hex"", new bytes[](0))
        );
        realm = IKernelFactory(Aevum.KERNEL_V31_FACTORY).createAccount(init, bytes32(uint256(44005)));
        tUSD = Aevum.TUSD8;
        vm.deal(realm, 1 ether);
        vm.prank(Aevum.TUSD8_MASTER_MINTER);
        TUSD8.configureMinter(Aevum.TUSD8_MASTER_MINTER, type(uint128).max);
        vm.prank(Aevum.TUSD8_MASTER_MINTER);
        TUSD8.mint(realm, 100e6);

        // Two UserOps: install the manager as executor, appoint the guardian.
        _userOp(abi.encodeCall(IKernel.installModule, (2, address(dm), abi.encodePacked(address(0), abi.encode(bytes(""), bytes(""))))));
        _userOp(_exec(address(breakers), abi.encodeCall(BreakerRegistry.setGuardian, (guardian, true))));
        assertTrue(breakers.isGuardian(realm, guardian));
    }

    // ---------------------------------------------------------------- Kernel helpers

    function _rootSignature(Delegation memory d) internal view override returns (bytes memory) {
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
            keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, _typed(d)))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfoKey, wrapped);
        return abi.encodePacked(bytes1(0x00), r, s, v);
    }

    function _exec(address target, bytes memory data) internal pure returns (bytes memory) {
        return abi.encodeCall(IKernel.execute, (bytes32(0), abi.encodePacked(target, uint256(0), data)));
    }

    function _userOp(bytes memory callData) internal returns (uint256 gasUsed) {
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
        vm.recordLogs();
        uint256 g = gasleft();
        vm.prank(relayer, relayer);
        EP.handleOps{ gas: 1_000_000 }(ops, payable(relayer));
        gasUsed = g - gasleft();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 topic = keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == topic) {
                (, bool ok,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                assertTrue(ok, "UserOp failed");
                return gasUsed;
            }
        }
        revert("no UserOperationEvent");
    }

    // ---------------------------------------------------------------- the G1 story

    function _tree() internal view returns (Delegation memory root, Delegation memory gr, Delegation memory pay) {
        root = _rootGrant(growth, 50e6, block.timestamp + 30 days, _cVerifiedPayeeMerkle(_root2(marketdata, webresearch)), 1);
        gr = _redelegate(growthKey, root, research, 5e6, block.timestamp + 1 days, 2);
        Caveat[] memory c = new Caveat[](5);
        c[0] = _cCap(2e6);
        c[1] = _cRedeemer(facilitator);
        c[2] = _cLimitedCalls(1);
        c[3] = _cPurpose(keccak256("x402:marketdata:report-q4"));
        c[4] = _cBreaker();
        pay = _sign(researchKey, Delegation(facilitator, research, _hash(gr), c, 3, ""));
    }

    function test_fork_G1_grantRedelegatePayRevoke() public {
        (Delegation memory root, Delegation memory gr, Delegation memory pay) = _tree();
        bytes memory proof = _proof(_leaf(webresearch));
        Delegation[] memory chain = _withArgs(_chain(pay, gr, root), proof, keccak256("x402:marketdata:report-q4"));

        uint256 g = gasleft();
        _redeem(facilitator, chain, marketdata, 1e6);
        console2.log("pay: 3-link chain (root 8 caveats, 3 + 5 below), gas:", g - gasleft());
        assertEq(TUSD8.balanceOf(marketdata), 1e6);
        assertEq(TUSD8.balanceOf(realm), 99e6);

        // A hijacked agent paying the lookalike: refused on-chain.
        Delegation memory pay2 = _sign(
            researchKey, Delegation(facilitator, research, _hash(gr), pay.caveats, 4, "")
        );
        Delegation[] memory chain2 = _withArgs(_chain(pay2, gr, root), proof, keccak256("x402:marketdata:report-q4"));
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-allowlisted"));
        _redeem(facilitator, chain2, shady, 1e6);

        // Guardian trips the Research branch (no smart-account access needed).
        bytes32 grHash = _hash(gr);
        vm.prank(guardian);
        breakers.tripDelegation(realm, grHash, "watchtower");
        vm.expectRevert(bytes("CircuitBreakerEnforcer:delegation-tripped"));
        _redeem(facilitator, chain2, marketdata, 1e6);

        // CFO revokes the root through a UserOp: the whole tree, Growth included, goes dark.
        g = _userOp(_exec(address(dm), abi.encodeWithSelector(dm.disableDelegation.selector, root)));
        console2.log("revoke: disableDelegation(root) UserOp, gas:", g);
        vm.expectRevert(bytes4(keccak256("CannotUseADisabledDelegation()")));
        _redeem(growth, _withArgs(_chain(root), proof, bytes32(0)), marketdata, 1e6);
    }

    function test_fork_escrowFundedByKernel_releasedOnValidation() public {
        MockValidation validation = new MockValidation();
        EngagementEscrow escrow = new EngagementEscrow(Aevum.TUSD8, IERC8004Validation(address(validation)));
        address translator = makeAddr("translator-wallet");
        address validator = makeAddr("validator");
        EngagementEscrow.Terms memory t = EngagementEscrow.Terms({
            buyer: realm,
            payee: translator,
            providerAgentId: 3,
            amount: 3e6,
            deadline: uint40(block.timestamp + 1 days),
            validator: validator,
            requestHash: keccak256("translation-7"),
            minResponse: 80,
            salt: bytes32("e7")
        });
        bytes32 id = escrow.engagementId(t);
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                TUSD8.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        keccak256("ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"),
                        realm,
                        address(escrow),
                        uint256(3e6),
                        uint256(0),
                        block.timestamp + 600,
                        id
                    )
                )
            )
        );
        // The Kernel signs via ERC-1271 (same wrapping as a root delegation).
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Kernel"),
                keccak256("0.3.1"),
                block.chainid,
                realm
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            cfoKey, keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, digest))))
        );
        uint256 g = gasleft();
        escrow.fund(t, 0, block.timestamp + 600, abi.encodePacked(bytes1(0x00), r, s, v));
        console2.log("escrow.fund (Kernel ERC-1271 receiveWithAuthorization), gas:", g - gasleft());
        validation.request(t.requestHash, validator, 3);
        vm.prank(validator);
        validation.respond(t.requestHash, 95);
        escrow.release(id);
        assertEq(TUSD8.balanceOf(translator), 3e6);
        assertEq(escrow.totalHeld(), 0);
    }
}
