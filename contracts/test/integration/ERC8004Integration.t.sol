// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { console2 } from "forge-std/console2.sol";
import { Delegation, ModeCode } from "@metamask/delegation-framework/utils/Types.sol";

import { QMBase } from "../utils/QMBase.sol";
import { ERC8004Deployer } from "../../script/lib/ERC8004Deployer.sol";
import { VerifiedPayeeRegistry } from "../../src/payees/VerifiedPayeeRegistry.sol";
import { EngagementEscrow } from "../../src/escrow/EngagementEscrow.sol";
import { IERC8004Identity, IERC8004Reputation, IERC8004Validation } from "../../src/interfaces/IERC8004.sol";
import {
    IERC8004IdentityRegistry,
    IERC8004ReputationRegistry,
    IERC8004ValidationRegistry,
    IERC8004Upgradeable,
    ERC8004WalletProof
} from "../../src/interfaces/IERC8004Registries.sol";

/// Phase 2 / gate G2 (contracts side) against the *real* compiled ERC-8004 v1 registries (b9e466c, solc 0.8.24
/// viaIR, OZ 5.4), deployed through the same ERC8004Deployer the Aevum deploy script uses:
///   register → setAgentWallet (EIP-712 / ERC-1271 proof) → giveFeedback → VerifiedPayeeRegistry.refresh →
///   a delegation chain with VerifiedPayeeEnforcer MODE_ERC8004 pays the verified vendor and refuses ShadyData,
///   a lookalike and a transferred agent; EngagementEscrow released / refunded by a real validationResponse.
contract ERC8004IntegrationTest is QMBase, ERC8004Deployer {
    IERC8004IdentityRegistry internal id8004;
    IERC8004ReputationRegistry internal rep8004;
    IERC8004ValidationRegistry internal val8004;
    EngagementEscrow internal escrow;

    address internal reviewer; // Acme's trusted reviewer (the CFO role in the scripts); not an agent owner
    address internal acmeOwner;
    address internal vendorOrg; // owns the vendor agent NFTs
    address internal mdWallet;
    uint256 internal mdKey;
    address internal shadyWallet;
    uint256 internal shadyKey;
    address internal trWallet;
    uint256 internal trKey;
    address internal validator;

    uint256 internal mdId;
    uint256 internal shadyId;
    uint256 internal trId;

    uint8 internal constant MIN_SCORE = 70;

    function setUp() public {
        _deployStack(); // DelegationManager, enforcers, breaker, mock tUSD8 + MockTreasury realm
        ERC8004Set memory s = _deployERC8004();
        id8004 = IERC8004IdentityRegistry(s.identity);
        rep8004 = IERC8004ReputationRegistry(s.reputation);
        val8004 = IERC8004ValidationRegistry(s.validation);
        // Replace QMBase's mock-backed payee registry with one over the real registries.
        payees = new VerifiedPayeeRegistry(curator, IERC8004Identity(s.identity), IERC8004Reputation(s.reputation));
        escrow = new EngagementEscrow(tUSD, IERC8004Validation(s.validation));

        reviewer = makeAddr("acme-cfo-reviewer");
        acmeOwner = makeAddr("acme-ops");
        vendorOrg = makeAddr("vendor-org");
        (mdWallet, mdKey) = makeAddrAndKey("marketdata-payout");
        (shadyWallet, shadyKey) = makeAddrAndKey("shadydata-payout");
        (trWallet, trKey) = makeAddrAndKey("translator-payout");
        validator = makeAddr("deterministic-validator");

        mdId = _register(vendorOrg, "MarketData", mdWallet, mdKey);
        shadyId = _register(vendorOrg, "ShadyData", shadyWallet, shadyKey);
        trId = _register(vendorOrg, "Translator", trWallet, trKey);

        vm.startPrank(reviewer);
        rep8004.giveFeedback(mdId, 92, 0, "quality", "x402", "", "", bytes32(0));
        rep8004.giveFeedback(shadyId, 20, 0, "quality", "x402", "", "", bytes32(0));
        rep8004.giveFeedback(trId, 90, 0, "quality", "x402", "", "", bytes32(0));
        vm.stopPrank();

        address[] memory r = new address[](1);
        r[0] = reviewer;
        vm.prank(curator);
        payees.setReviewers(r, "quality");
        payees.refresh(mdId);
        payees.refresh(shadyId);
        payees.refresh(trId);

        token.mint(realm, 10e6);
    }

    // ---------------------------------------------------------------- helpers

    function _register(address owner, string memory name, address wallet, uint256 walletKey) internal returns (uint256 agentId) {
        vm.prank(owner);
        agentId = id8004.register(string.concat("data:application/json,{\"name\":\"", name, "\"}"));
        _bindWallet(owner, agentId, wallet, walletKey);
    }

    function _bindWallet(address owner, uint256 agentId, address wallet, uint256 walletKey) internal {
        uint256 deadline = block.timestamp + 240;
        bytes32 digest = ERC8004WalletProof.digest(address(id8004), agentId, wallet, owner, deadline);
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(walletKey, digest);
        vm.prank(owner);
        id8004.setAgentWallet(agentId, wallet, deadline, abi.encodePacked(rr, ss, v));
    }

    /// CFO → Growth (cap 5, ERC-8004 payee rule) → Research (cap 2).
    function _chainToResearch(uint256 growthKey, address growth, address research)
        internal
        view
        returns (Delegation[] memory)
    {
        Delegation memory root = _rootGrant(growth, 5e6, block.timestamp + 7 days, _cVerifiedPayeeERC8004(MIN_SCORE), 1);
        Delegation memory sub = _redelegate(growthKey, root, research, 2e6, block.timestamp + 1 days, 2);
        return _chain(sub, root);
    }

    function _redeemFor(address research, Delegation[] memory chain, uint256 agentId, address to, uint256 amount)
        internal
        returns (bool)
    {
        return _tryRedeem(research, _withArgs(chain, abi.encode(agentId), bytes32(0)), to, amount);
    }

    // ---------------------------------------------------------------- registries

    function test_registriesDeployedTheS4Way() public view {
        assertEq(IERC8004Upgradeable(address(id8004)).owner(), address(this), "deployer owns the identity proxy");
        assertEq(IERC8004Upgradeable(address(rep8004)).owner(), address(this));
        assertEq(IERC8004Upgradeable(address(val8004)).owner(), address(this));
        assertEq(rep8004.getIdentityRegistry(), address(id8004));
        assertEq(val8004.getIdentityRegistry(), address(id8004));
        assertEq(id8004.getVersion(), "2.0.0"); // the real implementation, not the 0.0.1 bootstrap
        (, string memory name, string memory version,, address verifying,,) = id8004.eip712Domain();
        assertEq(name, "ERC8004IdentityRegistry");
        assertEq(version, "1");
        assertEq(verifying, address(id8004));
    }

    function test_walletProofs_eoaAndErc1271() public {
        assertEq(id8004.getAgentWallet(mdId), mdWallet);
        // Acme's payout wallet is its treasury (a smart account): ERC-1271 proof signed by the CFO.
        vm.prank(acmeOwner);
        uint256 acmeId = id8004.register("data:application/json,{\"name\":\"Acme\"}");
        assertEq(id8004.getAgentWallet(acmeId), acmeOwner, "defaults to the registrant");
        uint256 deadline = block.timestamp + 240;
        bytes32 digest = ERC8004WalletProof.digest(address(id8004), acmeId, realm, acmeOwner, deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfoKey, digest);
        vm.prank(acmeOwner);
        id8004.setAgentWallet(acmeId, realm, deadline, abi.encodePacked(r, s, v));
        assertEq(id8004.getAgentWallet(acmeId), realm);
        // A proof from the wrong key is refused (nobody can bind a wallet they don't control).
        (, uint256 malloryKey) = makeAddrAndKey("mallory");
        digest = ERC8004WalletProof.digest(address(id8004), mdId, makeAddr("0xBAD"), vendorOrg, deadline);
        (v, r, s) = vm.sign(malloryKey, digest);
        vm.prank(vendorOrg);
        vm.expectRevert(bytes("invalid wallet sig"));
        id8004.setAgentWallet(mdId, makeAddr("0xBAD"), deadline, abi.encodePacked(r, s, v));
    }

    function test_refreshCachesReviewerScores() public {
        (uint8 score, uint64 count,) = payees.scores(mdId);
        assertEq(score, 92);
        assertEq(count, 1);
        (score,,) = payees.scores(shadyId);
        assertEq(score, 20);
        // Self-feedback is refused by the registry; an untrusted reviewer's 100 doesn't move the cached score.
        vm.prank(vendorOrg);
        vm.expectRevert(bytes("Self-feedback not allowed"));
        rep8004.giveFeedback(shadyId, 100, 0, "quality", "", "", "", bytes32(0));
        vm.prank(makeAddr("sockpuppet"));
        rep8004.giveFeedback(shadyId, 100, 0, "quality", "", "", "", bytes32(0));
        payees.refresh(shadyId);
        (score,,) = payees.scores(shadyId);
        assertEq(score, 20, "only trusted reviewers count");
        assertTrue(payees.isVerified(mdWallet, mdId, MIN_SCORE, 1, 0));
        assertFalse(payees.isVerified(shadyWallet, shadyId, MIN_SCORE, 1, 0));
    }

    // ---------------------------------------------------------------- payments (MODE_ERC8004)

    function test_chainPaysVerifiedVendor_refusesShadyAndLookalike() public {
        (address growth, uint256 growthKey) = makeAddrAndKey("growth");
        address research = makeAddr("research");
        Delegation[] memory chain = _chainToResearch(growthKey, growth, research);

        // Verified vendor: paid.
        assertTrue(_redeemFor(research, chain, mdId, mdWallet, 0.5e6), "verified MarketData must be payable");
        assertEq(token.balanceOf(mdWallet), 0.5e6);

        // ShadyData: a real ERC-8004 agent with a real wallet proof, but its reputation (20) is under the bar.
        assertFalse(_redeemFor(research, chain, shadyId, shadyWallet, 0.5e6), "ShadyData must be refused");
        // Lookalike payee that claims to be MarketData: not its agentWallet.
        address lookalike = address(uint160(mdWallet) ^ 1);
        assertFalse(_redeemFor(research, chain, mdId, lookalike, 0.5e6), "lookalike must be refused");
        // A nonexistent agent id.
        assertFalse(_redeemFor(research, chain, 9_999, mdWallet, 0.5e6), "unknown agent must be refused");

        // The exact revert reason, once.
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(_withArgs(chain, abi.encode(shadyId), bytes32(0)));
        bytes[] memory calls = new bytes[](1);
        calls[0] = _transferCall(shadyWallet, 0.5e6);
        vm.prank(research);
        vm.expectRevert(bytes("VerifiedPayeeEnforcer:payee-not-verified"));
        dm.redeemDelegations(ctx, _modes(), calls);

        assertEq(token.balanceOf(shadyWallet), 0);
        assertEq(token.balanceOf(lookalike), 0);
        assertEq(token.balanceOf(realm), 10e6 - 0.5e6, "I4: only the verified payment left the treasury");
    }

    function test_transferredAgentLosesItsWallet() public {
        (address growth, uint256 growthKey) = makeAddrAndKey("growth");
        address research = makeAddr("research");
        Delegation[] memory chain = _chainToResearch(growthKey, growth, research);
        vm.prank(vendorOrg);
        id8004.transferFrom(vendorOrg, makeAddr("buyer-of-the-nft"), mdId);
        assertEq(id8004.getAgentWallet(mdId), address(0));
        assertFalse(_redeemFor(research, chain, mdId, mdWallet, 0.5e6), "wallet must not survive a transfer");
    }

    function test_reputationDropBlocksAfterRefresh() public {
        (address growth, uint256 growthKey) = makeAddrAndKey("growth");
        address research = makeAddr("research");
        Delegation[] memory chain = _chainToResearch(growthKey, growth, research);
        assertTrue(_redeemFor(research, chain, trId, trWallet, 0.1e6));
        vm.startPrank(reviewer);
        for (uint256 i; i < 3; ++i) rep8004.giveFeedback(trId, 10, 0, "quality", "", "", "", bytes32(0));
        vm.stopPrank();
        payees.refresh(trId); // (90 + 3×10) / 4 = 30
        assertFalse(_redeemFor(research, chain, trId, trWallet, 0.1e6), "a refreshed low score must block");
    }

    function _modes() internal pure returns (ModeCode[] memory) {
        return new ModeCode[](1); // single call, default exec type
    }

    // ---------------------------------------------------------------- escrow + ValidationRegistry

    function _escrowTerms(bytes32 salt) internal view returns (EngagementEscrow.Terms memory t) {
        t = EngagementEscrow.Terms({
            buyer: cfo,
            payee: trWallet,
            providerAgentId: trId,
            amount: 1e6,
            deadline: uint40(block.timestamp + 1 days),
            validator: validator,
            requestHash: keccak256(abi.encode("engagement", salt)),
            minResponse: 80,
            salt: salt
        });
    }

    function _fund(EngagementEscrow.Terms memory t) internal returns (bytes32 eid) {
        token.mint(cfo, t.amount);
        eid = escrow.engagementId(t);
        uint256 validBefore = block.timestamp + 600;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                token.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), cfo, address(escrow), uint256(t.amount), uint256(0), validBefore, eid
                    )
                )
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfoKey, digest);
        escrow.fund(t, 0, validBefore, abi.encodePacked(r, s, v));
    }

    /// The provider files the ERC-8004 validation request for its deliverable.
    function _request(EngagementEscrow.Terms memory t) internal {
        vm.prank(vendorOrg);
        val8004.validationRequest(validator, trId, "data:,deliverable", t.requestHash);
    }

    function test_escrow_releasedByValidationResponse() public {
        EngagementEscrow.Terms memory t = _escrowTerms("release");
        bytes32 eid = _fund(t);
        _request(t);
        // Pending: the registry already stamps lastUpdate on the request, but nobody has answered.
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(eid);
        vm.expectRevert(EngagementEscrow.NotRefundable.selector);
        escrow.refund(eid);

        vm.prank(validator);
        uint256 g = gasleft();
        val8004.validationResponse(t.requestHash, 92, "data:,ok", keccak256("report"), "translation");
        console2.log("validationResponse gas:", g - gasleft());
        g = gasleft();
        escrow.release(eid);
        console2.log("escrow.release (real ValidationRegistry) gas:", g - gasleft());
        assertEq(token.balanceOf(trWallet), 1e6);
        assertEq(escrow.totalFunded(), escrow.totalReleased() + escrow.totalRefunded() + escrow.totalHeld(), "I7");
    }

    function test_escrow_refundedBelowThreshold() public {
        EngagementEscrow.Terms memory t = _escrowTerms("refund");
        bytes32 eid = _fund(t);
        _request(t);
        vm.prank(validator);
        val8004.validationResponse(t.requestHash, 40, "data:,poor", keccak256("report"), "translation");
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(eid);
        escrow.refund(eid); // immediately, no need to wait for the deadline
        assertEq(token.balanceOf(cfo), 1e6);
        assertEq(token.balanceOf(trWallet), 0);
        assertEq(escrow.totalHeld(), 0, "I7");
    }

    function test_escrow_zeroScore() public {
        // A 0 with a response hash is a real answer: refund now.
        EngagementEscrow.Terms memory t = _escrowTerms("zero-hash");
        bytes32 eid = _fund(t);
        _request(t);
        vm.prank(validator);
        val8004.validationResponse(t.requestHash, 0, "", keccak256("failed"), "");
        escrow.refund(eid);
        assertEq(token.balanceOf(cfo), 1e6);

        // A bare 0 (no hash, no tag) is indistinguishable from "pending" in ERC-8004 v1: wait for the deadline.
        t = _escrowTerms("zero-bare");
        eid = _fund(t);
        _request(t);
        vm.prank(validator);
        val8004.validationResponse(t.requestHash, 0, "", bytes32(0), "");
        vm.expectRevert(EngagementEscrow.NotRefundable.selector);
        escrow.refund(eid);
        vm.warp(t.deadline + 1);
        escrow.refund(eid);
        assertEq(token.balanceOf(cfo), 2e6);
    }

    function test_escrow_otherValidatorOrAgentIgnored() public {
        EngagementEscrow.Terms memory t = _escrowTerms("impostor");
        bytes32 eid = _fund(t);
        // The request names a different validator than the buyer agreed to: its 100 doesn't release.
        address impostor = makeAddr("impostor-validator");
        vm.prank(vendorOrg);
        val8004.validationRequest(impostor, trId, "", t.requestHash);
        vm.prank(impostor);
        val8004.validationResponse(t.requestHash, 100, "", keccak256("x"), "");
        vm.expectRevert(EngagementEscrow.NotValidated.selector);
        escrow.release(eid);
    }

    // ---------------------------------------------------------------- gas

    function test_gas_phase2() public {
        (uint256 agentId, address w) = _gasRegisterAndBind();
        uint256 g = gasleft();
        vm.prank(reviewer);
        rep8004.giveFeedback(agentId, 92, 0, "quality", "x402", "https://vendor.example/x402", "", bytes32(0));
        console2.log("giveFeedback gas:", g - gasleft());
        g = gasleft();
        payees.refresh(agentId);
        console2.log("VerifiedPayeeRegistry.refresh (1 reviewer, 1 entry) gas:", g - gasleft());
        _gasPay(agentId, w);
    }

    function _gasRegisterAndBind() internal returns (uint256 agentId, address w) {
        address owner = makeAddr("gas-org");
        uint256 k;
        (w, k) = makeAddrAndKey("gas-wallet");
        string memory card =
            "data:application/json;base64,eyJ0eXBlIjoiaHR0cHM6Ly9laXBzLmV0aGVyZXVtLm9yZy9FSVBTL2VpcC04MDA0I3JlZ2lzdHJhdGlvbi12MSIsIm5hbWUiOiJNYXJrZXREYXRhIn0=";
        vm.prank(owner);
        uint256 g = gasleft();
        agentId = id8004.register(card);
        console2.log("register(agentURI) gas:", g - gasleft());
        uint256 deadline = block.timestamp + 240;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k, ERC8004WalletProof.digest(address(id8004), agentId, w, owner, deadline));
        bytes memory sig = abi.encodePacked(r, s, v);
        vm.prank(owner);
        g = gasleft();
        id8004.setAgentWallet(agentId, w, deadline, sig);
        console2.log("setAgentWallet (EIP-712 EOA) gas:", g - gasleft());
    }

    function _gasPay(uint256 agentId, address w) internal {
        (address growth, uint256 growthKey) = makeAddrAndKey("growth");
        address research = makeAddr("research");
        bytes[] memory ctx = new bytes[](1);
        ctx[0] = abi.encode(_withArgs(_chainToResearch(growthKey, growth, research), abi.encode(agentId), bytes32(0)));
        bytes[] memory calls = new bytes[](1);
        calls[0] = _transferCall(w, 0.25e6);
        ModeCode[] memory modes = _modes();
        vm.prank(research);
        uint256 g = gasleft();
        dm.redeemDelegations(ctx, modes, calls);
        console2.log("2-link payment, MODE_ERC8004 payee rule (mock tUSD8) gas:", g - gasleft());
        assertEq(token.balanceOf(w), 0.25e6);
    }
}
