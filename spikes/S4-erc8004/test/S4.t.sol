// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import { console2 } from "forge-std/console2.sol";
import { AevumKernelTest } from "spikes-common/AevumKernel.sol";
import { ERC1967Proxy } from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import { HardhatMinimalUUPS } from "erc8004/HardhatMinimalUUPS.sol";
import { IdentityRegistryUpgradeable } from "erc8004/IdentityRegistryUpgradeable.sol";
import { ReputationRegistryUpgradeable } from "erc8004/ReputationRegistryUpgradeable.sol";
import { ValidationRegistryUpgradeable } from "erc8004/ValidationRegistryUpgradeable.sol";

interface IUUPS {
    function upgradeToAndCall(address newImplementation, bytes calldata data) external payable;
    function owner() external view returns (address);
}

/// S4: deploy the ERC-8004 v1 registries the way upstream does (minimal UUPS bootstrap → upgrade to the
/// real implementation), then register a vendor and bind its payout wallet with an EIP-712 proof.
contract S4Test is AevumKernelTest {
    bytes32 internal constant AGENT_WALLET_SET_TYPEHASH =
        keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)");

    IdentityRegistryUpgradeable internal identity;
    ReputationRegistryUpgradeable internal reputation;
    ValidationRegistryUpgradeable internal validation;

    address internal vendorOwner;
    address internal payoutWallet;
    uint256 internal payoutKey;

    function setUp() public {
        address bootstrap = address(new HardhatMinimalUUPS());

        // Identity: proxy → minimal bootstrap (owner = msg.sender = this test) → upgrade + initialize()
        address idProxy =
            address(new ERC1967Proxy(bootstrap, abi.encodeCall(HardhatMinimalUUPS.initialize, (address(0)))));
        assertEq(IUUPS(idProxy).owner(), address(this), "owner must be the deployer, not a factory");
        IUUPS(idProxy).upgradeToAndCall(
            address(new IdentityRegistryUpgradeable()), abi.encodeCall(IdentityRegistryUpgradeable.initialize, ())
        );
        identity = IdentityRegistryUpgradeable(idProxy);

        address repProxy =
            address(new ERC1967Proxy(bootstrap, abi.encodeCall(HardhatMinimalUUPS.initialize, (idProxy))));
        IUUPS(repProxy).upgradeToAndCall(
            address(new ReputationRegistryUpgradeable()),
            abi.encodeCall(ReputationRegistryUpgradeable.initialize, (idProxy))
        );
        reputation = ReputationRegistryUpgradeable(repProxy);

        address valProxy =
            address(new ERC1967Proxy(bootstrap, abi.encodeCall(HardhatMinimalUUPS.initialize, (idProxy))));
        IUUPS(valProxy).upgradeToAndCall(
            address(new ValidationRegistryUpgradeable()),
            abi.encodeCall(ValidationRegistryUpgradeable.initialize, (idProxy))
        );
        validation = ValidationRegistryUpgradeable(valProxy);

        vendorOwner = makeAddr("marketdata-org");
        (payoutWallet, payoutKey) = makeAddrAndKey("marketdata-payout");
    }

    function _walletProof(uint256 key, address wallet, uint256 agentId, uint256 deadline, address verifier)
        internal
        view
        returns (bytes32 digest, bytes memory sig)
    {
        bytes32 domain = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                keccak256("ERC8004IdentityRegistry"),
                keccak256("1"),
                block.chainid,
                address(identity)
            )
        );
        digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                domain,
                keccak256(abi.encode(AGENT_WALLET_SET_TYPEHASH, agentId, wallet, identity.ownerOf(agentId), deadline))
            )
        );
        if (verifier == address(0)) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
            sig = abi.encodePacked(r, s, v);
        } else {
            sig = _kernelSign1271(key, verifier, digest);
        }
    }

    function test_S4_registerAndBindEoaWallet() public {
        vm.prank(vendorOwner);
        uint256 g = gasleft();
        uint256 agentId = identity.register("ipfs://marketdata-agent-card");
        console2.log("register(agentURI) gas:", g - gasleft());
        assertEq(identity.getAgentWallet(agentId), vendorOwner, "defaults to the registrant");

        uint256 deadline = block.timestamp + 240;
        (, bytes memory sig) = _walletProof(payoutKey, payoutWallet, agentId, deadline, address(0));
        vm.prank(vendorOwner);
        g = gasleft();
        identity.setAgentWallet(agentId, payoutWallet, deadline, sig);
        console2.log("setAgentWallet (EIP-712 EOA proof) gas:", g - gasleft());
        assertEq(identity.getAgentWallet(agentId), payoutWallet);
    }

    function test_S4_walletProofRequired() public {
        vm.prank(vendorOwner);
        uint256 agentId = identity.register("ipfs://x");
        (, uint256 mallory) = makeAddrAndKey("mallory");
        uint256 deadline = block.timestamp + 240;
        // Proof signed by someone other than the wallet being bound → rejected (lookalike-payee defence).
        (, bytes memory sig) = _walletProof(mallory, payoutWallet, agentId, deadline, address(0));
        vm.prank(vendorOwner);
        vm.expectRevert();
        identity.setAgentWallet(agentId, payoutWallet, deadline, sig);
        // And a non-owner can't bind anything.
        (, sig) = _walletProof(payoutKey, payoutWallet, agentId, deadline, address(0));
        vm.prank(makeAddr("stranger"));
        vm.expectRevert(bytes("Not authorized"));
        identity.setAgentWallet(agentId, payoutWallet, deadline, sig);
    }

    function test_S4_walletClearedOnTransfer() public {
        vm.prank(vendorOwner);
        uint256 agentId = identity.register("ipfs://x");
        uint256 deadline = block.timestamp + 240;
        (, bytes memory sig) = _walletProof(payoutKey, payoutWallet, agentId, deadline, address(0));
        vm.prank(vendorOwner);
        identity.setAgentWallet(agentId, payoutWallet, deadline, sig);
        vm.prank(vendorOwner);
        identity.transferFrom(vendorOwner, makeAddr("buyer"), agentId);
        assertEq(identity.getAgentWallet(agentId), address(0), "wallet must not survive a transfer");
    }

    /// Fork only: the payout wallet is a Kernel v3.1 account; the proof is an ERC-1271 signature.
    function test_S4_bindKernelWalletViaERC1271() public {
        if (block.chainid != 440050 && block.chainid != 44005) return; // needs the Kernel factory
        (address kernelOwner, uint256 kernelOwnerKey) = makeAddrAndKey("translator-org-cfo");
        address kernelWallet = _createKernel(kernelOwner, bytes32(uint256(8004)));
        vm.prank(vendorOwner);
        uint256 agentId = identity.register("ipfs://translator");
        uint256 deadline = block.timestamp + 240;
        (, bytes memory sig) = _walletProof(kernelOwnerKey, kernelWallet, agentId, deadline, kernelWallet);
        vm.prank(vendorOwner);
        uint256 g = gasleft();
        identity.setAgentWallet(agentId, kernelWallet, deadline, sig);
        console2.log("setAgentWallet (Kernel ERC-1271 proof) gas:", g - gasleft());
        assertEq(identity.getAgentWallet(agentId), kernelWallet);
    }

    /// The VerifiedPayeeEnforcer would read reputation on every payment. getSummary is O(feedback).
    function test_S4_reputationSummaryGasScaling() public {
        vm.prank(vendorOwner);
        uint256 agentId = identity.register("ipfs://x");
        address[] memory reviewers = new address[](3);
        for (uint256 i; i < 3; ++i) reviewers[i] = makeAddr(string.concat("reviewer-", vm.toString(i)));

        uint256[4] memory sizes = [uint256(1), 10, 30, 90];
        uint256 written;
        for (uint256 k; k < sizes.length; ++k) {
            while (written < sizes[k]) {
                vm.prank(reviewers[written % 3]);
                reputation.giveFeedback(agentId, 90, 0, "quality", "x402", "", "", bytes32(0));
                ++written;
            }
            uint256 g = gasleft();
            (uint64 count, int128 value,) = reputation.getSummary(agentId, reviewers, "quality", "");
            console2.log("getSummary entries / gas:", count, g - gasleft());
            assertEq(value, 90);
        }
        // Self-feedback is refused.
        vm.prank(vendorOwner);
        vm.expectRevert(bytes("Self-feedback not allowed"));
        reputation.giveFeedback(agentId, 100, 0, "quality", "", "", "", bytes32(0));
    }

    function test_S4_validationRequestResponse() public {
        vm.prank(vendorOwner);
        uint256 agentId = identity.register("ipfs://translator");
        address validator = makeAddr("deterministic-validator");
        bytes32 requestHash = keccak256("engagement-7/deliverable-v1");
        vm.prank(vendorOwner);
        validation.validationRequest(validator, agentId, "ipfs://req", requestHash);
        vm.prank(validator);
        uint256 g = gasleft();
        validation.validationResponse(requestHash, 92, "ipfs://resp", keccak256("resp"), "translation");
        console2.log("validationResponse gas:", g - gasleft());
        (address v, uint256 id, uint8 response,,,) = validation.getValidationStatus(requestHash);
        assertEq(v, validator);
        assertEq(id, agentId);
        assertEq(response, 92);
        vm.prank(makeAddr("not-validator"));
        vm.expectRevert(bytes("not validator"));
        validation.validationResponse(requestHash, 100, "", bytes32(0), "");
    }
}
