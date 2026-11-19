// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Test } from "forge-std/Test.sol";
import { Delegation, Caveat, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";
import { AllowedTargetsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedTargetsEnforcer.sol";
import { AllowedMethodsEnforcer } from "@metamask/delegation-framework/enforcers/AllowedMethodsEnforcer.sol";
import { ERC20TransferAmountEnforcer } from
    "@metamask/delegation-framework/enforcers/ERC20TransferAmountEnforcer.sol";
import { RedeemerEnforcer } from "@metamask/delegation-framework/enforcers/RedeemerEnforcer.sol";
import { ValueLteEnforcer } from "@metamask/delegation-framework/enforcers/ValueLteEnforcer.sol";
import { TimestampEnforcer } from "@metamask/delegation-framework/enforcers/TimestampEnforcer.sol";
import { LimitedCallsEnforcer } from "@metamask/delegation-framework/enforcers/LimitedCallsEnforcer.sol";

import { KernelDelegationManager } from "../../src/delegation/KernelDelegationManager.sol";
import { BreakerRegistry } from "../../src/breaker/BreakerRegistry.sol";
import { CircuitBreakerEnforcer } from "../../src/enforcers/CircuitBreakerEnforcer.sol";
import { PurposeTagEnforcer } from "../../src/enforcers/PurposeTagEnforcer.sol";
import { VerifiedPayeeEnforcer } from "../../src/enforcers/VerifiedPayeeEnforcer.sol";
import { VerifiedPayeeRegistry } from "../../src/payees/VerifiedPayeeRegistry.sol";
import { IERC8004Identity, IERC8004Reputation } from "../../src/interfaces/IERC8004.sol";
import { MockFiatToken, MockTreasury, MockIdentity, MockReputation } from "./Mocks.sol";

/// Shared local stack: DelegationManager (Kernel adapter), stock + Quartermaster enforcers, BreakerRegistry,
/// VerifiedPayeeRegistry over mock ERC-8004, a FiatToken-like tUSD8 and a MockTreasury realm.
abstract contract QMBase is Test {
    bytes32 internal constant ROOT_AUTHORITY = bytes32(type(uint256).max);
    bytes4 internal constant TRANSFER = 0xa9059cbb;

    KernelDelegationManager internal dm;
    AllowedTargetsEnforcer internal allowedTargets;
    AllowedMethodsEnforcer internal allowedMethods;
    ERC20TransferAmountEnforcer internal transferAmount;
    RedeemerEnforcer internal redeemerEnf;
    ValueLteEnforcer internal valueLte;
    TimestampEnforcer internal timestamp;
    LimitedCallsEnforcer internal limitedCalls;
    BreakerRegistry internal breakers;
    CircuitBreakerEnforcer internal breaker;
    PurposeTagEnforcer internal purpose;
    VerifiedPayeeEnforcer internal verifiedPayee;
    VerifiedPayeeRegistry internal payees;
    MockIdentity internal identity;
    MockReputation internal reputation;
    MockFiatToken internal token;
    MockTreasury internal treasury;
    /// The budget's account (MockTreasury locally, a real Kernel v3.1 on the fork) and the token it spends.
    address internal realm;
    address internal tUSD;

    uint256 internal cfoKey;
    address internal cfo;
    address internal guardian;
    address internal curator;

    function _deployStack() internal {
        (cfo, cfoKey) = makeAddrAndKey("cfo");
        guardian = makeAddr("guardian");
        curator = makeAddr("curator");
        dm = new KernelDelegationManager(makeAddr("dm-owner"));
        allowedTargets = new AllowedTargetsEnforcer();
        allowedMethods = new AllowedMethodsEnforcer();
        transferAmount = new ERC20TransferAmountEnforcer();
        redeemerEnf = new RedeemerEnforcer();
        valueLte = new ValueLteEnforcer();
        timestamp = new TimestampEnforcer();
        limitedCalls = new LimitedCallsEnforcer();
        breakers = new BreakerRegistry();
        breaker = new CircuitBreakerEnforcer(breakers);
        purpose = new PurposeTagEnforcer();
        verifiedPayee = new VerifiedPayeeEnforcer();
        identity = new MockIdentity();
        reputation = new MockReputation();
        payees = new VerifiedPayeeRegistry(
            curator, IERC8004Identity(address(identity)), IERC8004Reputation(address(reputation))
        );
        address[] memory reviewers = new address[](1);
        reviewers[0] = makeAddr("trusted-reviewer");
        vm.prank(curator);
        payees.setReviewers(reviewers, "quality");
        token = new MockFiatToken();
        treasury = new MockTreasury(cfo, address(dm));
        realm = address(treasury);
        tUSD = address(token);
        vm.prank(cfo);
        treasury.rootCall(address(breakers), 0, abi.encodeCall(BreakerRegistry.setGuardian, (guardian, true)));
    }

    /// Deploy only the contracts (fork tests bring their own realm and token).
    function _deployCore() internal {
        (cfo, cfoKey) = makeAddrAndKey("cfo");
        guardian = makeAddr("guardian");
        curator = makeAddr("curator");
        dm = new KernelDelegationManager(makeAddr("dm-owner"));
        allowedTargets = new AllowedTargetsEnforcer();
        allowedMethods = new AllowedMethodsEnforcer();
        transferAmount = new ERC20TransferAmountEnforcer();
        redeemerEnf = new RedeemerEnforcer();
        valueLte = new ValueLteEnforcer();
        timestamp = new TimestampEnforcer();
        limitedCalls = new LimitedCallsEnforcer();
        breakers = new BreakerRegistry();
        breaker = new CircuitBreakerEnforcer(breakers);
        purpose = new PurposeTagEnforcer();
        verifiedPayee = new VerifiedPayeeEnforcer();
    }

    /// How the realm signs a root delegation. MockTreasury: ERC-1271 over the raw typed-data hash.
    function _rootSignature(Delegation memory d) internal view virtual returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfoKey, _typed(d));
        return abi.encodePacked(r, s, v);
    }

    /// Register a verified vendor: ERC-8004 identity with `wallet`, reputation `score` from `count` reviews.
    function _registerVendor(uint256 agentId, address wallet, int128 score, uint64 count) internal {
        identity.set(agentId, makeAddr(string.concat("vendor-owner-", vm.toString(agentId))), wallet);
        reputation.set(agentId, count, score, 0);
        payees.refresh(agentId);
    }

    // ---------------------------------------------------------------- caveat builders

    function _cTarget(address t) internal view returns (Caveat memory) {
        return Caveat(address(allowedTargets), abi.encodePacked(t), "");
    }

    function _cTransferOnly() internal view returns (Caveat memory) {
        return Caveat(address(allowedMethods), abi.encodePacked(TRANSFER), "");
    }

    function _cNoValue() internal view returns (Caveat memory) {
        return Caveat(address(valueLte), abi.encode(uint256(0)), "");
    }

    function _cCap(uint256 cap) internal view returns (Caveat memory) {
        return Caveat(address(transferAmount), abi.encodePacked(tUSD, cap), "");
    }

    function _cExpiry(uint256 before_) internal view returns (Caveat memory) {
        return Caveat(address(timestamp), abi.encodePacked(uint128(0), uint128(before_)), "");
    }

    function _cBreaker() internal view returns (Caveat memory) {
        return Caveat(address(breaker), abi.encodePacked(realm), "");
    }

    function _cRedeemer(address r) internal view returns (Caveat memory) {
        return Caveat(address(redeemerEnf), abi.encodePacked(r), "");
    }

    function _cLimitedCalls(uint256 n) internal view returns (Caveat memory) {
        return Caveat(address(limitedCalls), abi.encode(n), "");
    }

    function _cPurpose(bytes32 required) internal view returns (Caveat memory) {
        return Caveat(address(purpose), required == bytes32(0) ? bytes("") : abi.encodePacked(required), "");
    }

    function _cVerifiedPayeeERC8004(uint8 minScore) internal view returns (Caveat memory) {
        return Caveat(
            address(verifiedPayee),
            abi.encode(uint8(1), address(payees), bytes32(0), minScore, uint64(1), uint40(0)),
            ""
        );
    }

    function _cVerifiedPayeeMerkle(bytes32 root) internal view returns (Caveat memory) {
        return Caveat(address(verifiedPayee), abi.encode(uint8(2), address(0), root, uint8(0), uint64(0), uint40(0)), "");
    }

    // ---------------------------------------------------------------- delegations

    function _hash(Delegation memory d) internal view returns (bytes32) {
        return dm.getDelegationHash(d);
    }

    function _typed(Delegation memory d) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", dm.getDomainHash(), dm.getDelegationHash(d)));
    }

    function _sign(uint256 key, Delegation memory d) internal view returns (Delegation memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _typed(d));
        d.signature = abi.encodePacked(r, s, v);
        return d;
    }

    /// The standard root grant: tUSD8 transfers only, no native value, a lifetime cap, an expiry, the breaker.
    function _rootGrant(address delegate, uint256 cap, uint256 expiry, Caveat memory payeeRule, uint256 salt)
        internal
        view
        returns (Delegation memory d)
    {
        Caveat[] memory c = new Caveat[](6);
        c[0] = _cTarget(tUSD);
        c[1] = _cTransferOnly();
        c[2] = _cNoValue();
        c[3] = _cCap(cap);
        c[4] = _cExpiry(expiry);
        c[5] = _cBreaker();
        Caveat[] memory all = c;
        if (payeeRule.enforcer != address(0)) {
            all = new Caveat[](7);
            for (uint256 i; i < 6; ++i) all[i] = c[i];
            all[6] = payeeRule;
        }
        d = Delegation(delegate, realm, ROOT_AUTHORITY, all, salt, "");
        d.signature = _rootSignature(d);
    }

    /// A redelegation: a narrower cap, its own expiry, the breaker.
    function _redelegate(uint256 parentKey, Delegation memory parent, address delegate, uint256 cap, uint256 expiry, uint256 salt)
        internal
        view
        returns (Delegation memory d)
    {
        Caveat[] memory c = new Caveat[](3);
        c[0] = _cCap(cap);
        c[1] = _cExpiry(expiry);
        c[2] = _cBreaker();
        d = Delegation(delegate, parent.delegate, _hash(parent), c, salt, "");
        d = _sign(parentKey, d);
    }

    function _transferCall(address to, uint256 amount) internal view returns (bytes memory) {
        return abi.encodePacked(tUSD, uint256(0), abi.encodeWithSelector(TRANSFER, to, amount));
    }

    /// Fill caveat args that the redeemer supplies (payee proof / agent id, purpose) on every link.
    function _withArgs(Delegation[] memory chain, bytes memory payeeArgs, bytes32 purposeTag)
        internal
        view
        returns (Delegation[] memory)
    {
        for (uint256 i; i < chain.length; ++i) {
            for (uint256 j; j < chain[i].caveats.length; ++j) {
                if (chain[i].caveats[j].enforcer == address(verifiedPayee)) chain[i].caveats[j].args = payeeArgs;
                if (chain[i].caveats[j].enforcer == address(purpose)) chain[i].caveats[j].args = abi.encode(purposeTag);
            }
        }
        return chain;
    }

    function _redeem(address redeemer, Delegation[] memory chain, address to, uint256 amount) internal {
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(chain);
        ModeCode[] memory modes = new ModeCode[](1);
        bytes[] memory calls = new bytes[](1);
        calls[0] = _transferCall(to, amount);
        vm.prank(redeemer);
        dm.redeemDelegations(ctx, modes, calls);
    }

    /// Same as _redeem but returns success instead of reverting (for handlers and fuzzing).
    function _tryRedeem(address redeemer, Delegation[] memory chain, address to, uint256 amount) internal returns (bool ok) {
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(chain);
        ModeCode[] memory modes = new ModeCode[](1);
        bytes[] memory calls = new bytes[](1);
        calls[0] = _transferCall(to, amount);
        vm.prank(redeemer);
        try dm.redeemDelegations(ctx, modes, calls) {
            ok = true;
        } catch { }
    }

    function _chain(Delegation memory a) internal pure returns (Delegation[] memory c) {
        c = new Delegation[](1);
        c[0] = a;
    }

    function _chain(Delegation memory leaf, Delegation memory root) internal pure returns (Delegation[] memory c) {
        c = new Delegation[](2);
        (c[0], c[1]) = (leaf, root);
    }

    function _chain(Delegation memory leaf, Delegation memory mid, Delegation memory root)
        internal
        pure
        returns (Delegation[] memory c)
    {
        c = new Delegation[](3);
        (c[0], c[1], c[2]) = (leaf, mid, root);
    }

    /// OpenZeppelin standard-tree leaf for an address.
    function _leaf(address a) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(a))));
    }

    /// Two-leaf Merkle root (sorted pair, as OpenZeppelin MerkleProof expects).
    function _root2(address a, address b) internal pure returns (bytes32) {
        (bytes32 x, bytes32 y) = (_leaf(a), _leaf(b));
        return x < y ? keccak256(abi.encodePacked(x, y)) : keccak256(abi.encodePacked(y, x));
    }

    function _proof(bytes32 sibling) internal pure returns (bytes memory) {
        bytes32[] memory p = new bytes32[](1);
        p[0] = sibling;
        return abi.encode(p);
    }
}
