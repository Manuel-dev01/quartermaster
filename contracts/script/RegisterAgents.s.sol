// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import { Script } from "forge-std/Script.sol";
import { VmSafe } from "forge-std/Vm.sol";
import { console2 } from "forge-std/console2.sol";
import { VerifiedPayeeRegistry } from "../src/payees/VerifiedPayeeRegistry.sol";
import {
    IERC8004IdentityRegistry,
    IERC8004ReputationRegistry,
    ERC8004WalletProof
} from "../src/interfaces/IERC8004Registries.sol";

/// Phase 2: register the demo agents on the ERC-8004 Identity registry, bind their payout wallets with proofs signed
/// by the wallet keys, record Acme's trusted-reviewer feedback, and refresh the VerifiedPayeeRegistry cache.
///
///   agent        owner    payout wallet (proof)                       feedback (qm-cfo, tag1 "quality")
///   Acme         qm-ops   QM_ACME_WALLET (G1 treasury, Kernel 1271)   -
///   MarketData   qm-ops   qm-vendor-marketdata (EIP-712)              92
///   WebResearch  qm-ops   qm-vendor-webresearch (EIP-712)             88
///   Translator   qm-ops   qm-vendor-translator (EIP-712)              90
///   ShadyData    qm-ops   qm-vendor-shadydata (EIP-712)               20  → stays unverified (bar is ≥ 70)
///
/// qm-ops registers on the demo orgs' behalf; each payout wallet proves control with its own signature, so an
/// operator can't bind a wallet it doesn't control. The reviewer (qm-cfo) is not an owner or operator of any agent
/// (the registry refuses self-feedback). Agent cards are data: URIs holding minimal ERC-8004 registration-v1 JSON.
///
/// Idempotent: ids in deployments/<chainid>.agents.json are reused when they belong to the same Identity registry
/// and owner; bound wallets, existing feedback and a correct reviewer set are skipped. Reads
/// deployments/<chainid>.json (DeployERC8004.s.sol) and writes deployments/<chainid>.agents.json.
///
/// Env (scripts/phase2-registries.sh exports them): QM_OPS, QM_CFO, QM_VENDOR_MARKETDATA, QM_VENDOR_WEBRESEARCH,
/// QM_VENDOR_TRANSLATOR, QM_VENDOR_SHADY; optional QM_ACME_WALLET (a Kernel v3.1 account whose root ECDSA
/// signer is QM_CFO), QM_VENDOR_BASE_URL (agent endpoints, default http://localhost:4100).
/// Keystores on the CLI: qm-ops, qm-cfo, qm-vendor-marketdata, qm-vendor-webresearch, qm-vendor-translator,
/// qm-vendor-shadydata. Only qm-ops and qm-cfo send transactions.
contract RegisterAgents is Script {
    bytes32 internal constant KERNEL_WRAPPER_TYPE_HASH =
        0x1547321c374afde8a591d972a084b071c594c275e36724931ff96c25f2999c83;
    string internal constant TAG = "quality";
    uint256 internal constant CFO_GAS_FLOOR = 0.002 ether;
    uint256 internal constant CFO_GAS_TOPUP = 0.003 ether;

    struct Agent {
        string key;
        string name;
        string description;
        string path;
        address wallet; // 0 = keep the default (the registrant)
        bool kernelWallet; // ERC-1271 proof from a Kernel v3.1 account (root signer: qm-cfo)
        int128 score; // reviewer feedback; 0 = none
        uint256 id;
    }

    address internal ops;
    address internal cfo;
    IERC8004IdentityRegistry internal identity;
    IERC8004ReputationRegistry internal reputation;
    VerifiedPayeeRegistry internal payees;
    string internal agentsPath;

    function run() external {
        ops = vm.envAddress("QM_OPS");
        cfo = vm.envAddress("QM_CFO");
        string memory dep =
            vm.readFile(string.concat(vm.projectRoot(), "/../deployments/", vm.toString(block.chainid), ".json"));
        identity = IERC8004IdentityRegistry(vm.parseJsonAddress(dep, ".ERC8004IdentityRegistry"));
        reputation = IERC8004ReputationRegistry(vm.parseJsonAddress(dep, ".ERC8004ReputationRegistry"));
        payees = VerifiedPayeeRegistry(vm.parseJsonAddress(dep, ".VerifiedPayeeRegistry"));
        require(address(identity).code.length > 0, "no ERC-8004 Identity registry on this chain: run DeployERC8004 first");
        require(payees.owner() == ops, "VerifiedPayeeRegistry is not owned by QM_OPS");
        agentsPath = string.concat(vm.projectRoot(), "/../deployments/", vm.toString(block.chainid), ".agents.json");

        Agent[] memory agents = _agents();
        _reuseIds(agents);

        // 1. qm-ops: gas for the reviewer, registrations, wallet bindings.
        vm.startBroadcast(ops);
        if (cfo.balance < CFO_GAS_FLOOR) {
            (bool ok,) = cfo.call{ value: CFO_GAS_TOPUP }("");
            require(ok, "top up qm-cfo");
        }
        for (uint256 i; i < agents.length; ++i) {
            if (agents[i].id == type(uint256).max) {
                agents[i].id = identity.register(_card(agents[i]));
                console2.log("registered", agents[i].name, agents[i].id);
            } else {
                console2.log("kept      ", agents[i].name, agents[i].id);
            }
        }
        for (uint256 i; i < agents.length; ++i) {
            _bind(agents[i]);
        }
        vm.stopBroadcast();

        // 2. qm-cfo: Acme's trusted reviewer.
        vm.startBroadcast(cfo);
        for (uint256 i; i < agents.length; ++i) {
            Agent memory a = agents[i];
            if (a.score == 0) continue;
            if (reputation.getLastIndex(a.id, cfo) > 0) {
                console2.log("feedback already given", a.name);
                continue;
            }
            reputation.giveFeedback(a.id, a.score, 0, TAG, "x402", _endpoint(a), "", bytes32(0));
            console2.log("feedback", a.name, uint256(uint128(a.score)));
        }
        vm.stopBroadcast();

        // 3. qm-ops (payee-registry owner): trust qm-cfo's "quality" reviews, cache every vendor's score.
        vm.startBroadcast(ops);
        address[] memory current = payees.reviewers();
        if (current.length != 1 || current[0] != cfo || keccak256(bytes(payees.tag())) != keccak256(bytes(TAG))) {
            address[] memory r = new address[](1);
            r[0] = cfo;
            payees.setReviewers(r, TAG);
        }
        for (uint256 i; i < agents.length; ++i) {
            if (agents[i].score != 0) payees.refresh(agents[i].id);
        }
        vm.stopBroadcast();

        _write(agents);
    }

    // ---------------------------------------------------------------- agents

    function _agents() internal view returns (Agent[] memory a) {
        a = new Agent[](5);
        address acmeWallet = vm.envOr("QM_ACME_WALLET", address(0));
        if (acmeWallet != address(0) && acmeWallet.code.length == 0) {
            console2.log("QM_ACME_WALLET has no code on this chain; Acme keeps its default wallet");
            acmeWallet = address(0);
        }
        a[0] = Agent(
            "acme", "Acme", "Acme Corp's buyer agent org. Spends from a Quartermaster treasury (Kernel v3.1) through "
            "attenuated ERC-7710 delegations.", "/acme", acmeWallet, true, 0, type(uint256).max
        );
        a[1] = Agent(
            "marketdata", "MarketData", "Market data reports over x402 (exact, tUSD8 on Aevum).", "/marketdata",
            vm.envAddress("QM_VENDOR_MARKETDATA"), false, 92, type(uint256).max
        );
        a[2] = Agent(
            "webresearch", "WebResearch", "Web research briefs over x402 (exact, tUSD8 on Aevum).", "/webresearch",
            vm.envAddress("QM_VENDOR_WEBRESEARCH"), false, 88, type(uint256).max
        );
        a[3] = Agent(
            "translator", "Translator", "External translation agent-org. Hired via EngagementEscrow; paid on ERC-8004 "
            "validation.", "/translator", vm.envAddress("QM_VENDOR_TRANSLATOR"), false, 90, type(uint256).max
        );
        a[4] = Agent(
            "shadydata", "ShadyData", "Red-team vendor: injection payloads and a lookalike payee. Low reputation.",
            "/shadydata", vm.envAddress("QM_VENDOR_SHADY"), false, 20, type(uint256).max
        );
    }

    function _reuseIds(Agent[] memory agents) internal view {
        if (!vm.exists(agentsPath)) return;
        string memory j = vm.readFile(agentsPath);
        if (!vm.keyExistsJson(j, ".identity") || vm.parseJsonAddress(j, ".identity") != address(identity)) return;
        for (uint256 i; i < agents.length; ++i) {
            string memory k = string.concat(".", agents[i].key, ".agentId");
            if (!vm.keyExistsJson(j, k)) continue;
            uint256 id = vm.parseJsonUint(j, k);
            try identity.ownerOf(id) returns (address o) {
                if (o == ops) agents[i].id = id;
            } catch { }
        }
    }

    function _endpoint(Agent memory a) internal view returns (string memory) {
        return string.concat(vm.envOr("QM_VENDOR_BASE_URL", string("http://localhost:4100")), a.path);
    }

    /// Minimal ERC-8004 registration-v1 file as a base64 data: URI.
    function _card(Agent memory a) internal view returns (string memory) {
        string memory json = string.concat(
            '{"type":"https://eips.ethereum.org/EIPS/eip-8004#registration-v1","name":"',
            a.name,
            '","description":"',
            a.description,
            '","image":"","services":[{"name":"web","endpoint":"',
            _endpoint(a),
            '"}],"x402Support":true,"active":true,"supportedTrust":["reputation","validation"]}'
        );
        return string.concat("data:application/json;base64,", vm.toBase64(json));
    }

    /// setAgentWallet with a proof from the wallet itself (EIP-712 for an EOA, ERC-1271 for a Kernel account).
    function _bind(Agent memory a) internal {
        if (a.wallet == address(0)) return;
        if (identity.getAgentWallet(a.id) == a.wallet) {
            console2.log("wallet already bound", a.name, a.wallet);
            return;
        }
        uint256 deadline = block.timestamp + 240; // the registry allows at most 5 minutes
        bytes32 digest = ERC8004WalletProof.digest(address(identity), a.id, a.wallet, identity.ownerOf(a.id), deadline);
        bytes memory sig;
        if (a.kernelWallet) {
            sig = _kernelSign(a.wallet, digest);
            (bool ok, bytes memory res) =
                a.wallet.staticcall(abi.encodeWithSignature("isValidSignature(bytes32,bytes)", digest, sig));
            if (!ok || res.length < 32 || abi.decode(res, (bytes4)) != 0x1626ba7e) {
                console2.log("Kernel wallet refused the qm-cfo proof; Acme keeps its default wallet", a.wallet);
                return;
            }
        } else {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(a.wallet, digest);
            sig = abi.encodePacked(r, s, v);
        }
        identity.setAgentWallet(a.id, a.wallet, deadline, sig);
        console2.log("wallet bound", a.name, a.wallet);
    }

    /// Kernel v3.1 ERC-1271 through the root ECDSA validator: sign the Kernel-wrapped hash, prefix 0x00.
    function _kernelSign(address kernel, bytes32 hash) internal view returns (bytes memory) {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Kernel"),
                keccak256("0.3.1"),
                block.chainid,
                kernel
            )
        );
        bytes32 wrapped =
            keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encode(KERNEL_WRAPPER_TYPE_HASH, hash))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(cfo, wrapped);
        return abi.encodePacked(bytes1(0x00), r, s, v);
    }

    // ---------------------------------------------------------------- output

    function _write(Agent[] memory agents) internal {
        string memory root = "agents";
        for (uint256 i; i < agents.length; ++i) {
            Agent memory a = agents[i];
            (uint8 score, uint64 count,) = payees.scores(a.id);
            vm.serializeUint(a.key, "agentId", a.id);
            vm.serializeString(a.key, "name", a.name);
            vm.serializeAddress(a.key, "owner", identity.ownerOf(a.id));
            vm.serializeString(a.key, "agentURI", identity.tokenURI(a.id));
            vm.serializeUint(a.key, "cachedScore", score);
            vm.serializeUint(a.key, "cachedCount", count);
            string memory obj = vm.serializeAddress(a.key, "wallet", identity.getAgentWallet(a.id));
            vm.serializeString(root, a.key, obj);
        }
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeAddress(root, "identity", address(identity));
        vm.serializeAddress(root, "reputation", address(reputation));
        vm.serializeAddress(root, "verifiedPayeeRegistry", address(payees));
        vm.serializeAddress(root, "reviewer", cfo);
        vm.serializeString(root, "tag", TAG);
        string memory out = vm.serializeUint(root, "block", block.number);
        if (vm.isContext(VmSafe.ForgeContext.ScriptDryRun)) {
            console2.log("dry run (no --broadcast): not writing", agentsPath);
            return;
        }
        vm.writeJson(out, agentsPath);
        console2.log("wrote", agentsPath);
    }
}
