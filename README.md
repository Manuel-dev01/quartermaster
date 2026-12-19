# Quartermaster

**An org chart for agent money on QDay Aevum.**

A CFO gives AI agents budgets as ERC-7710 delegations from a Kernel v3.1 treasury that holds tUSD8. Agents hand
narrower slices to sub-agents and hire agents from other companies (escrowed fee, ERC-8004 validation). Every payment
is an x402 v2 request settled by our public facilitator, redeems the whole delegation chain on chain, and can only
reach an ERC-8004-verified payee. A guardian freezes a whole branch in one transaction, and receipts follow each
payment until its CDK batch is ZK-verified.

*Budgets flow down. Revocation cascades. Every payment traces back to a human.*

> **The hosted demo is retired (December 2026).** Quartermaster was built for QDay's Aevum Builder Challenge #1, and
> the hosted backend (facilitator, vendors, gateway) has been shut down since the challenge ended, so the website's
> Try it, Run it live and console no longer work. The contracts are still deployed on Aevum testnet, and every
> transaction in the [evidence pack](docs/EVIDENCE.md) can still be checked on the explorer. To see it working, watch
> the [demo video](https://youtu.be/xtsk5oKlQFc) or run the whole stack locally with the
> [quickstart](#2-90-second-quickstart).

> Based on Aevum Starter Kit (MIT, PQA Labs): https://github.com/qday-io/aevum-starter-kit (commit `b3ee8af`).
> The kit's original README is kept at [`docs/STARTER_KIT_README.md`](docs/STARTER_KIT_README.md).

| | |
|---|---|
| **Demo video (4:21)** | https://youtu.be/xtsk5oKlQFc |
| **Run it locally** | [90-second quickstart](#2-90-second-quickstart) (Docker, Aevum fork) |
| Evidence pack (addresses, tx hashes, tests) | [`docs/EVIDENCE.md`](docs/EVIDENCE.md) |
| Gateway API reference | [`docs/api/gateway.md`](docs/api/gateway.md) |
| Hosted demo (retired) | ~~https://quartermaster-console.vercel.app~~, ~~backend-production-0fb17e65.up.railway.app~~ |
| All docs | [`docs/README.md`](docs/README.md) |

---

## Contents
1. [The problem](#1-the-problem)
2. [90-second quickstart](#2-90-second-quickstart)
3. [How it works](#3-how-it-works) (diagrams)
4. [Core workflows](#4-core-workflows)
5. [Aevum addresses](#5-aevum-addresses)
6. [Curated transactions](#6-curated-transactions)
7. [API reference](#7-api-reference)
8. [Integration notes, one per Aevum primitive](#8-integration-notes)
9. [Assumptions and limitations](#9-assumptions-and-limitations)
10. [Configuration](#10-configuration)
11. [Repository layout and tech](#11-repository-layout-and-tech)
12. [Tests](#12-tests)
13. [Roadmap](#13-roadmap)
14. [Licenses](#14-licenses)

---

## 1. The problem

Agents now spend money, and they now hire other agents. The controls haven't caught up.

- **Injected agents drain wallets.** In May 2026 a prompt hidden in Morse code made an AI-linked wallet send roughly
  $150–200K ([Giskard write-up](https://www.giskard.ai/knowledge/how-grok-got-prompt-injected-an-x-user-drained-150-000-from-an-ai-wallet),
  [OECD incident](https://oecd.ai/en/incidents/2026-05-04-4a73)). A smarter prompt doesn't fix this. Limits the agent
  can't override do.
- **The volume is coming.** Gartner expects AI agents to intermediate about **$15T of B2B purchases by 2028**
  ([MarketScale](https://marketscale.com/industries/software-and-technology/zero-click-commerce-arrives-ai-agents-set-to-intermediate-15-trillion-in-b2b-purchases-by-2028/));
  McKinsey forecasts **$3–5T of agentic commerce by 2030**
  ([Digital Commerce 360](https://www.digitalcommerce360.com/2025/10/20/mckinsey-forecast-5-trillion-agentic-commerce-sales-2030/)).
- **Today's tools are flat.** A session key with a cap can't hand a sub-agent a smaller budget, can't be granted to an
  agent at another company, and can't be revoked as a tree. Agent cards from Ramp, Brex and Mercury
  ([Ramp docs](https://docs.ramp.com/llms-guides/agent-cards.txt)) stop at your company's edge and can't pay $0.002
  per API call.

Quartermaster's answer is the org chart: authority flows down a tree of on-chain delegations, each strictly narrower
than its parent; every payment carries its whole chain, so its lineage back to a human is checkable on the explorer;
and one transaction cuts off a branch.

What it costs on Aevum today (measured, see [`docs/EVIDENCE.md`](docs/EVIDENCE.md)): a 3-level delegated payment is
**~630k gas (≈ 0.00063 tQDAY)**, a branch freeze is **~51k gas**, and a judge goes from the landing page to a settled
payment in **14.4 s**. An unattended 26-hour soak settled **1,050 micro-payments** on Aevum (98.31 %, 0 reverted txs;
[report](docs/evidence/soak-44005.md)).

## 2. 90-second quickstart

### What Try it does
The hosted Try it is retired; the [local stack](#run-the-whole-stack-locally-docker) below serves the same flow at
http://localhost:13000. While it was live, a first-time visitor went from the landing page to a settled payment on
Aevum in 14.4 s ([G4 evidence](docs/evidence/G4-44005.md)):
1. Press **Try it**. Your browser makes a throwaway key and the gateway issues it a sandbox budget: **0.05 tUSD8 for
   30 minutes**, redelegated from a treasury grant.
2. Pay MarketData 0.01 tUSD8. The browser signs an x402 `erc7710` payment; the facilitator's relayer pays the gas.
3. Try to break it: pay the unverified ShadyData, overspend the cap, replay the payment. Each one is refused with a
   plain-language reason.
4. Open **Console** for the budget tree, receipts with finality chips, approvals, alerts and the red-team panel.

With the local stack running, poke the facilitator directly:
```bash
curl -s http://localhost:18080/facilitator/supported
curl -si http://localhost:18080/vendors/marketdata/report | head -1   # HTTP/1.1 402 Payment Required
```

### Get the code
```bash
git clone https://github.com/Manuel-dev01/quartermaster.git
cd quartermaster
```
On Windows, use Git Bash for every command below. The scripts set Git's long-path support for the nested Solidity
submodules; if a plain `git` command still reports "Filename too long", clone into a short folder such as `C:\qm`.

### Run the whole stack locally (Docker)
Needs Docker (Compose v2) and Git Bash on Windows. Fork mode starts an anvil fork of Aevum (`--hardfork shanghai`,
chain 440050) and generates throwaway keys; it never touches the testnet.
```bash
bash scripts/demo-up.sh fork --console   # facilitator, vendors, indexer, receipts, watchtower, signer, gateway, edge, console
# console  http://localhost:13000      edge  http://localhost:18080  (/api, /vendors, /facilitator, /healthz)
bash scripts/demo-up.sh status
bash scripts/demo-up.sh down fork --wipe
```
- **Timing:** the first run builds the images, about 12 minutes; later runs start in about 5.
- **Try it works on the fork.** The script makes a throwaway key the treasury's owner on the fork only (anvil
  impersonation), and that key signs the sandbox's root grant. Nothing touches the testnet.
- **The fork's admin token** (kill switches, approvals, live runs) is in `deploy/.run/fork/gateway-admin-token`.
- **AI features:** for the policy assistant, put `DEEPSEEK_API_KEY=…` in `deploy/.run/fork/gateway.env` and rerun.
  The live agent showcase (**Run it live** on `/story`) signs with the project's testnet keys, so it ran only on the
  hosted demo, which is retired; the demo video shows a real run, and `/story` still replays a recorded one.
- **"An earlier fork stack left a signer vault":** start clean with `bash scripts/demo-up.sh down fork --wipe`.
- **Finality:** on a fork, receipts stay at "sequenced" because anvil has no `zkevm_*` methods. That's expected
  ([DEPLOY §12](docs/DEPLOY.md#12-required-code-changes)); the health check reports it as a warning.

### Develop
Needs Node 22+, pnpm 11, Foundry and gitleaks (the pre-commit hook refuses to commit without it).
```bash
bash scripts/init-submodules.sh                      # Solidity deps we compile (shallow)
pnpm install                                         # also wires .githooks (gitleaks pre-commit)
(cd contracts && npm ci && FOUNDRY_PROFILE=erc8004 forge build)   # ERC-8004 registries, own profile
pnpm contracts:build && pnpm contracts:test          # forge build + Shanghai opcode check; unit, fuzz, invariants I1–I7
pnpm typecheck
pnpm test                                            # every package's unit tests (~6 min); chain-only tests skip
bash scripts/fork.sh                                 # local Aevum fork, Shanghai rules, chain 440050, :8555
```
Hosting it yourself (Railway, Fly, Vercel, secrets, top-ups, rollback): [`docs/DEPLOY.md`](docs/DEPLOY.md).

## 3. How it works

### System
```mermaid
flowchart LR
  subgraph People
    CFO["CFO<br/>(Kernel owner, ECDSA)"]
    GUARD["Guardian<br/>(breaker key)"]
    JUDGE["Visitor / judge<br/>(browser key)"]
  end
  subgraph Agents["Agents (DeepSeek, typed tools)"]
    G["Growth"] --> R["Research"]
    G --> X["Translator<br/>(external org)"]
  end
  subgraph Backend["Backend (one Railway service)"]
    GW["Gateway /api"]
    SG["Signer<br/>(vault, pre-sign policy)"]
    FAC["x402 facilitator<br/>/supported /verify /settle"]
    VEN["Vendors<br/>(x402 paywalls)"]
    IDX["Indexer"] --> RCP["Receipts<br/>+ CDK finality"]
    WT["Watchtower"]
  end
  subgraph Aevum["Aevum 44005"]
    T["Kernel v3.1 treasury<br/>(tUSD8)"]
    DM["KernelDelegationManager<br/>+ caveat enforcers"]
    BR["BreakerRegistry"]
    REG["ERC-8004 registries<br/>+ VerifiedPayeeRegistry"]
    ESC["EngagementEscrow"]
  end
  CFO -- "signs grants (off-chain, free)" --> G
  Agents -- "sign via" --> SG
  Agents -- "x402 request" --> VEN
  JUDGE -- "x402 request" --> VEN
  VEN -- "verify / settle" --> FAC
  FAC -- "redeemDelegations(chain)" --> DM
  DM -- "executeFromExecutor" --> T
  T -- "tUSD8 transfer" --> VEN
  DM --- REG
  DM --- BR
  GUARD -- "trip / quarantine (1 tx)" --> BR
  WT -- "N refusals → quarantine" --> BR
  GW --- SG
  GW --- IDX
  ESC --- REG
```

The console (Next.js on Vercel) talks only to the gateway. The signer listens on loopback and is the only process
that decrypts agent keys; the LLM process never sees one ([threat model](THREAT_MODEL.md)).

### A delegated payment, step by step
```mermaid
sequenceDiagram
  autonumber
  participant A as Agent (Research)
  participant S as SDK (in the agent)
  participant V as Vendor (x402 paywall)
  participant F as Facilitator
  participant DM as DelegationManager
  participant T as Treasury (Kernel v3.1)
  A->>V: GET /marketdata/report
  V-->>A: 402 + PAYMENT-REQUIRED (payTo, amount, asset, erc7710 redeemer)
  A->>S: payX402(url, chain)
  S->>S: payee = ERC-8004 agentWallet and verified? price ≤ budget left? (typed sources only)
  S->>S: sign single-use leaf → facilitator (amount, Redeemer, LimitedCalls 1, PurposeTag, breaker)
  S->>V: retry with PAYMENT-SIGNATURE (leaf + full chain)
  V->>F: POST /settle
  F->>F: verify: chain links, DM allowlist, leaf unspent, eth_call simulation
  F->>F: ledger row "submitted" (key erc7710:leafHash) before broadcast
  F->>DM: redeemDelegations([leaf, …, root], transfer(payTo, amount))
  DM->>DM: run every caveat on every link (caps, expiry, payee, breaker, purpose)
  DM->>T: executeFromExecutor(tUSD8.transfer)
  T-->>V: tUSD8 to the vendor's verified wallet
  F-->>V: success + tx hash (or settlement_pending)
  V-->>A: 200 + content + PAYMENT-RESPONSE
  Note over F: replaying the same header returns the stored result; no second tx
```

### A delegation chain and its caveats
Each link is an EIP-712 signature (the root is an ERC-1271 signature from the Kernel treasury). Caveats from **every**
link run on every payment, so a child can never spend more, longer or elsewhere than its parent.
```mermaid
flowchart TB
  ROOT["<b>Root grant</b>: treasury → Growth (CFO signs, ERC-1271)<br/>AllowedTargets [tUSD8] · AllowedMethods [transfer] · ValueLte 0<br/>ERC20TransferAmount 0.50 · ERC20PeriodTransfer 0.50/week<br/>Timestamp ≤ month end · CircuitBreaker(treasury)<br/>VerifiedPayee (ERC-8004, score ≥ 80)"]
  MID["<b>Redelegation</b>: Growth → Research (Growth signs, free)<br/>ERC20TransferAmount 0.05 · Timestamp 24 h · CircuitBreaker(treasury)"]
  LEAF["<b>Payment leaf</b>: Research → facilitator relayer (single use)<br/>ERC20TransferAmount = price · Redeemer(relayer) · LimitedCalls 1<br/>PurposeTag(invoice) · CircuitBreaker(treasury)"]
  APPROVAL["<b>CFO approval</b> (over-limit buys): treasury → agent<br/>exact amount · LimitedCalls 1 · 10 min · one-payee Merkle list"]
  ROOT --> MID --> LEAF
  APPROVAL -. "replaces the agent's own chain for one payment" .-> LEAF
```

### Finality of a receipt
```mermaid
stateDiagram-v2
  [*] --> signed: payment signed
  signed --> submitted: facilitator broadcast (ledger row first)
  submitted --> sequenced: in a block (~1 s)
  sequenced --> virtual: batch posted to L1 (~30 min)
  virtual --> verified: ZK proof accepted (~77–80 min)
  submitted --> failed: reverted / relayer refused
  sequenced --> orphaned: block dropped (reorg)
  verified --> [*]
```
Stages come from `zkevm_batchNumberByBlockNumber`, `zkevm_virtualBatchNumber` and `zkevm_verifiedBatchNumber`. G2
measured 12:55:37 sequenced → 13:27:21 virtual → 14:12:49 verified ([G2](docs/evidence/G2-44005.md)).

## 4. Core workflows

| Workflow | Who acts | On chain? | Code | Evidence on Aevum |
|---|---|---|---|---|
| **Create a treasury** | CFO wallet signs one UserOp; our ops key relays `handleOps` | 1 tx: Kernel deploy + install executor + appoint guardian | [`services/gateway/src/setup.ts`](services/gateway/src/setup.ts) | G1: factory call + executor UserOp ([table](docs/evidence/G1-44005.md)); the wizard's one-tx version is fork-tested (335,899 gas) |
| **Grant a budget** | CFO signs a root delegation | No (free, instant) | `grantRoot` in [`packages/sdk/src/grants.ts`](packages/sdk/src/grants.ts) | every payment below redeems one |
| **Redelegate** | An agent signs a narrower child | No | `redelegate` | 3- and 4-link payments |
| **Pay** | Agent → vendor → facilitator | 1 tx (`redeemDelegations`) | `payX402` in [`packages/sdk/src/pay.ts`](packages/sdk/src/pay.ts) | [0x3345f669…](https://explorer-test.qday.info/tx/0x3345f66936c20af6f4afb61c38295f85e2a83d82042c93f18e32bbbd9991252b) |
| **Approve an over-limit buy** | CFO signs a single-use delegation for one exact payment | 1 tx when paid | `grantSingleUse`, `payX402Approved` | [0x24caea74…](https://explorer-test.qday.info/tx/0x24caea740e165b7262dc20060aff7f716c94a5e09442887490da29d580aba17b) |
| **Hire an external agent** | CFO signs tUSD8 `receiveWithAuthorization` (ERC-1271) for the escrow; provider files a validation request; validator answers; anyone releases | 4 txs | [`packages/sdk/src/escrow.ts`](packages/sdk/src/escrow.ts), [`EngagementEscrow.sol`](contracts/src/escrow/EngagementEscrow.sol) | fund [0x1a98155e…](https://explorer-test.qday.info/tx/0x1a98155ec8d6a80e3d5e9ffb1d2feca32d0ea7b6f847cd7fb6dd646d87cf141b) → release [0xeb877ab8…](https://explorer-test.qday.info/tx/0xeb877ab86c29dd7c25d27ce1ba26e0ec400f13f60274b58fb8b97a71c526efd7) |
| **Freeze a branch** | Guardian (or the watchtower) | 1 tx, ~51k gas | `breakerCalls` in `grants.ts`, [`BreakerRegistry.sol`](contracts/src/breaker/BreakerRegistry.sol) | [0x89a799f7…](https://explorer-test.qday.info/tx/0x89a799f7b029d3143c75b6d586d74d26dbbd46fc245cc919663e636acf3f92bb) |
| **Revoke for good** | The delegator: a treasury UserOp for a root, a plain tx for an agent's link | 1 tx | `revokeCall` | [0x069c10a9…](https://explorer-test.qday.info/tx/0x069c10a97443ec5b124c34761af95972c91c17e042e6626caf3274265adb3df2) |
| **Audit** | Finance exports receipts; each row lists its authority chain back to the CFO | No | [`services/receipts`](services/receipts) | [showcase ledger](docs/evidence/showcase-44005.md#ledger-finance-export) |

**Injection defence.** Payment parameters (payee, amount, asset) come only from typed sources: the seller's x402
`PaymentRequired` and the ERC-8004 registry. Vendor text goes through a quarantined extractor (structured output, no
tools) and never reaches the planner raw ([ADR-002](docs/adr/ADR-002-llm-provider.md),
[`services/agents/src/llm/extractor.ts`](services/agents/src/llm/extractor.ts)). Even a fully hijacked agent is boxed
in by the caveats: the red team's compromised agent sends its own `redeemDelegations`, and the chain reverts it
([red team](docs/evidence/redteam-44005.md)).

## 5. Aevum addresses

All on Aevum testnet (chain 44005). Deployed from commit `7b3c910` (Phase 1, block 3,606,241) and `811dc5c` (ERC-8004
and Phase 2, block 3,648,396); source of truth [`deployments/44005.json`](deployments/44005.json) and
[`deployments/44005.agents.json`](deployments/44005.agents.json). The Blockscout verifier is broken on Aevum, so
contracts are unverified there; build the commit to compare bytecode.

### Our contracts
| Contract | Address | Role |
|---|---|---|
| KernelDelegationManager | [`0xD2cB139905fbe06fc8770905D8ba3d77D9e98008`](https://explorer-test.qday.info/address/0xD2cB139905fbe06fc8770905D8ba3d77D9e98008) | MetaMask DelegationManager 1.3.0 + 4 no-op ERC-7579 hooks so Kernel can install it as an executor |
| BreakerRegistry | [`0x6CB3A2d7E9F05584Bf0aF3136fA714a023D23f70`](https://explorer-test.qday.info/address/0x6CB3A2d7E9F05584Bf0aF3136fA714a023D23f70) | Guardians trip a delegation, quarantine an agent or freeze a realm; only the realm (treasury) resets |
| CircuitBreakerEnforcer | [`0x9ff3f4e28b6B641fFe1A2510c7AC7e680b9C4105`](https://explorer-test.qday.info/address/0x9ff3f4e28b6B641fFe1A2510c7AC7e680b9C4105) | Refuses any redemption the registry has stopped |
| VerifiedPayeeEnforcer | [`0xa80268c95013adb59D8679c854d5fC86e9143c99`](https://explorer-test.qday.info/address/0xa80268c95013adb59D8679c854d5fC86e9143c99) | Payee must be a verified ERC-8004 agent wallet, or in a Merkle allowlist |
| PurposeTagEnforcer | [`0xEDb34040c7fE866c170c759a6CA2A870D0Ff86eD`](https://explorer-test.qday.info/address/0xEDb34040c7fE866c170c759a6CA2A870D0Ff86eD) | Binds and emits the invoice / task id |
| VerifiedPayeeRegistry | [`0x5F17c77491AfE84E7545b067CA211D1e45775F25`](https://explorer-test.qday.info/address/0x5F17c77491AfE84E7545b067CA211D1e45775F25) | O(1) payee check over ERC-8004 with a cached, permissionlessly refreshed reputation score |
| EngagementEscrow | [`0x96A44Cc7fe66200B4FD4B4aF9D872D84D0012fb5`](https://explorer-test.qday.info/address/0x96A44Cc7fe66200B4FD4B4aF9D872D84D0012fb5) | Hired agent's fee: funded by EIP-3009, released on ERC-8004 validation or buyer acceptance, refunded after the deadline |
| ERC-8004 IdentityRegistry (proxy) | [`0x333Af68776cC483b461C13F76C61E757c912BE66`](https://explorer-test.qday.info/address/0x333Af68776cC483b461C13F76C61E757c912BE66) | Agent identities (ERC-721) and `agentWallet` |
| ERC-8004 ReputationRegistry (proxy) | [`0x5a26F5349f1290A6936d6b0738a8d2a0Bf9b74cc`](https://explorer-test.qday.info/address/0x5a26F5349f1290A6936d6b0738a8d2a0Bf9b74cc) | Feedback |
| ERC-8004 ValidationRegistry (proxy) | [`0x34E13f83953bA96Ea8817Ee70b5950851EDf6fF9`](https://explorer-test.qday.info/address/0x34E13f83953bA96Ea8817Ee70b5950851EDf6fF9) | Validation requests and responses (escrow release) |
| ERC-8004 implementations | [Identity](https://explorer-test.qday.info/address/0x2aAAB78Df5E77cAD0261c0A6C9273ECE5729abea) · [Reputation](https://explorer-test.qday.info/address/0x21A28D545629a8214fc93A373a0caB9d0aFB72CE) · [Validation](https://explorer-test.qday.info/address/0xdFC8fB9F1D60C7BEa2B5E22A0bfA4d45a962a40b) · [bootstrap](https://explorer-test.qday.info/address/0x9ae843672D2FdbE263eD9001e28CC265699076B2) | UUPS implementations and the bootstrap proxy implementation |

### MetaMask Delegation Framework enforcers (stock, built for Shanghai)
| Enforcer | Address |
|---|---|
| AllowedTargetsEnforcer | [`0x5af210dca5B04922182b1A88F1292E71fA643D93`](https://explorer-test.qday.info/address/0x5af210dca5B04922182b1A88F1292E71fA643D93) |
| AllowedMethodsEnforcer | [`0x3D89C1b10492ac79aE2B4b456E8ec1482731E388`](https://explorer-test.qday.info/address/0x3D89C1b10492ac79aE2B4b456E8ec1482731E388) |
| ValueLteEnforcer | [`0x073a7281cCd6d07f7d4D0F8e1418Ac3C52b01FDC`](https://explorer-test.qday.info/address/0x073a7281cCd6d07f7d4D0F8e1418Ac3C52b01FDC) |
| ERC20TransferAmountEnforcer | [`0x8281C487392089f8f750E1fee6cEf09DafBDE4F7`](https://explorer-test.qday.info/address/0x8281C487392089f8f750E1fee6cEf09DafBDE4F7) |
| ERC20PeriodTransferEnforcer | [`0xb10d77Bb21f0bFC22cB15925CE924699bb4B9EBB`](https://explorer-test.qday.info/address/0xb10d77Bb21f0bFC22cB15925CE924699bb4B9EBB) |
| TimestampEnforcer | [`0xB266d0a172d714Af585dE7F2B1767C274869058d`](https://explorer-test.qday.info/address/0xB266d0a172d714Af585dE7F2B1767C274869058d) |
| LimitedCallsEnforcer | [`0x96D2B00e4FfEc208C79dbB3e783Ab00D11c40f14`](https://explorer-test.qday.info/address/0x96D2B00e4FfEc208C79dbB3e783Ab00D11c40f14) |
| RedeemerEnforcer | [`0x3cD3ca1b349FC47F1eA0f258481FBC28D60fe7a5`](https://explorer-test.qday.info/address/0x3cD3ca1b349FC47F1eA0f258481FBC28D60fe7a5) |

### Accounts and agents
| What | Address |
|---|---|
| Acme treasury (Kernel v3.1, ERC-8004 agent 0) | [`0xC19314F353a846E5E3332c69B596CC7731295A68`](https://explorer-test.qday.info/address/0xC19314F353a846E5E3332c69B596CC7731295A68) |
| CFO (treasury owner, reputation reviewer) | [`0xbFe398f1CDe78869Ab75cc330deC8cdae1817717`](https://explorer-test.qday.info/address/0xbFe398f1CDe78869Ab75cc330deC8cdae1817717) |
| Deployer (qm-ops; registry ownership handed to the treasury on 2026-12-01) | [`0xa476C4993ece89A951430bCbAff4f81cf51EaBD7`](https://explorer-test.qday.info/address/0xa476C4993ece89A951430bCbAff4f81cf51EaBD7) |
| Facilitator relayer (erc7710 redeemer) | [`0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD`](https://explorer-test.qday.info/address/0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD) |
| MarketData (agent 1, score 92) | [`0xfD0f2b2D6F0396Ac8D2551bCA376C211f19d4c29`](https://explorer-test.qday.info/address/0xfD0f2b2D6F0396Ac8D2551bCA376C211f19d4c29) |
| WebResearch (agent 2, score 88) | [`0xb44aA6CCe3f7a6fd06ee4114c53941f2C25c0571`](https://explorer-test.qday.info/address/0xb44aA6CCe3f7a6fd06ee4114c53941f2C25c0571) |
| Translator, external agent-org (agent 3, score 90) | [`0x04B54F92113a40ED45CD3A6D6107aB033D0A3Ea7`](https://explorer-test.qday.info/address/0x04B54F92113a40ED45CD3A6D6107aB033D0A3Ea7) |
| ShadyData, red-team vendor (agent 4, score 20: **not** verified) | [`0x2D2256870De41d62D6BBb00Ab39da455E0Ce588f`](https://explorer-test.qday.info/address/0x2D2256870De41d62D6BBb00Ab39da455E0Ce588f) |

### Aevum system contracts we use
| Contract | Address |
|---|---|
| tUSD8 (Circle FiatToken v2.2 proxy, 6 decimals, EIP-712 `tUSD8` / `"2"`) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |
| EntryPoint v0.7 | [`0x0000000071727De22E5E9d8BAf0edAc6f37da032`](https://explorer-test.qday.info/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032) |
| Kernel v3.1 factory | [`0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419`](https://explorer-test.qday.info/address/0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419) |
| Kernel v3.1 implementation | [`0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D`](https://explorer-test.qday.info/address/0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D) |
| ZeroDev ECDSA validator | [`0x845ADb2C711129d4f3966735eD98a9F09fC4cE57`](https://explorer-test.qday.info/address/0x845ADb2C711129d4f3966735eD98a9F09fC4cE57) |
| Multicall3 | [`0xcA11bde05977b3631167028862bE2a173976CA11`](https://explorer-test.qday.info/address/0xcA11bde05977b3631167028862bE2a173976CA11) |
| Arachnid CREATE2 deployer | [`0x4e59b44847b379578588920cA78FbF26c0B4956C`](https://explorer-test.qday.info/address/0x4e59b44847b379578588920cA78FbF26c0B4956C) |

## 6. Curated transactions

Twenty highlights. The full pack with what each one proves, plus every gate table, is in
[`docs/EVIDENCE.md`](docs/EVIDENCE.md).

| # | What | Tx | Gas |
|---:|---|---|---:|
| 1 | Install the DelegationManager as the treasury's executor (UserOp via `handleOps`) | [0xa1cccdda…](https://explorer-test.qday.info/tx/0xa1cccdda15b937b4f7a7a6ffee78d6e8d9ecb749f699582e2dc1d89574c37a75) | 182,877 |
| 2 | First delegated payment: 3-link chain → MarketData (G1) | [0x369230af…](https://explorer-test.qday.info/tx/0x369230af27553ece1a138e8f0945fd2ef2701a0d3e83d317736296508b9edf7f) | 631,922 |
| 3 | Lookalike payee refused on chain (`payee-not-allowlisted`) | [0xe4019a6f…](https://explorer-test.qday.info/tx/0xe4019a6f09e900b4d0608d9fdba08f2182daa7d0379f2a49bde02b0c2093c45f) | 374,620 (reverted) |
| 4 | Guardian trips the Research link | [0xb6bb613b…](https://explorer-test.qday.info/tx/0xb6bb613be13adff14d9562329a65a2b0e3afe046ffeb0a825b75519e84c3fa9d) | 51,492 |
| 5 | Payment after the trip refused (`delegation-tripped`) | [0x67b34e05…](https://explorer-test.qday.info/tx/0x67b34e0549252af37c5601482aeab72c26d301ea58018ada100b29d746da1653) | reverted |
| 6 | CFO revokes the root grant (UserOp, `disableDelegation`) | [0x069c10a9…](https://explorer-test.qday.info/tx/0x069c10a97443ec5b124c34761af95972c91c17e042e6626caf3274265adb3df2) | 213,860 |
| 7 | Sibling branch refused after the revoke (`CannotUseADisabledDelegation`) | [0xe2f8fdca…](https://explorer-test.qday.info/tx/0xe2f8fdca7a02c25614050d36c452d78ee80c559ac03516a0db1ffba7dbaeb0a6) | reverted |
| 8 | G2: 3-level x402 `erc7710` payment, followed to ZK-verified (77 min) | [0x3345f669…](https://explorer-test.qday.info/tx/0x3345f66936c20af6f4afb61c38295f85e2a83d82042c93f18e32bbbd9991252b) | 628,794 |
| 9 | CFO single-use approval redeemed (over-limit buy) | [0x24caea74…](https://explorer-test.qday.info/tx/0x24caea740e165b7262dc20060aff7f716c94a5e09442887490da29d580aba17b) | — |
| 10 | Escrow funded by the treasury's ERC-1271 `receiveWithAuthorization` | [0x1a98155e…](https://explorer-test.qday.info/tx/0x1a98155ec8d6a80e3d5e9ffb1d2feca32d0ea7b6f847cd7fb6dd646d87cf141b) | 361,324 |
| 11 | Translator files its ERC-8004 validation request | [0xe0035e7d…](https://explorer-test.qday.info/tx/0xe0035e7d471802fe4f6d00bbca0e619156eaeb8ae51c75dc0d53f40967b42381) | — |
| 12 | Validator answers 95 | [0x6dc73276…](https://explorer-test.qday.info/tx/0x6dc73276ec1dd0df37f1fd0e058f5d0211bae37ca97de6925f0edc41cfef8dd5) | — |
| 13 | Escrowed fee released to the Translator | [0xeb877ab8…](https://explorer-test.qday.info/tx/0xeb877ab86c29dd7c25d27ce1ba26e0ec400f13f60274b58fb8b97a71c526efd7) | — |
| 14 | Compromised agent's own redemption reverted (`payee-not-verified`) | [0x84a76908…](https://explorer-test.qday.info/tx/0x84a76908e69dea49fb439d1b6da9bff50244042c7bf58ce13ab491d74c936e19) | reverted |
| 15 | Watchtower freezes Research automatically | [0xbe0ea0ba…](https://explorer-test.qday.info/tx/0xbe0ea0ba8a25a649a2257cda22ffe067b9e071171a588d859fd772ee3e63548f) | — |
| 16 | "Freeze Growth": one tx stops the whole subtree, external Translator included | [0x89a799f7…](https://explorer-test.qday.info/tx/0x89a799f7b029d3143c75b6d586d74d26dbbd46fc245cc919663e636acf3f92bb) | — |
| 17 | Red team: quarantined runaway agent's redemption reverted (4-link chain) | [0xc92ae7dc…](https://explorer-test.qday.info/tx/0xc92ae7dc8e43df464fbfd8350b6cef160e8b95da71fcba910600363b96a28ea0) | reverted |
| 18 | ERC-8004: bind the treasury as Acme's `agentWallet` with a Kernel ERC-1271 proof | [0xee366fc4…](https://explorer-test.qday.info/tx/0xee366fc4e796b8e0b63668a68cad5d08acc0a66cfbe48893a37b3aaedce9ea5b) | 70,778 |
| 19 | G4: a first-time visitor's sandbox payment from a phone browser | [0xcac996e8…](https://explorer-test.qday.info/tx/0xcac996e82bba56d7eae4ba371657b5424bf558f010aff1ed974d3b7d0885f387) | — |
| 20 | G4 re-run on the redesigned console (14.4 s landing → settled) | [0x2dd48a3e…](https://explorer-test.qday.info/tx/0x2dd48a3eb2ee6b87778f6362338c8d5e63879796ce52f0a1ea50cb9baf92adf9) | — |

## 7. API reference

| Surface | Doc | Code |
|---|---|---|
| `@quartermaster/sdk`: grant, redelegate, revoke, budgets, pay, approvals, escrow | [`docs/api/sdk.md`](docs/api/sdk.md) | [`packages/sdk`](packages/sdk) |
| `@quartermaster/x402-aevum`: x402 v2 types, client builders, paywall, facilitator core | [`packages/x402-aevum/README.md`](packages/x402-aevum/README.md) | [`packages/x402-aevum`](packages/x402-aevum) |
| Facilitator HTTP API: `/supported`, `/verify`, `/settle`, `/settlements/:id`, errors, idempotency, pending flow | [`docs/api/facilitator.md`](docs/api/facilitator.md) | [`services/facilitator`](services/facilitator) |
| Gateway HTTP API (what the console uses) | [`docs/api/gateway.md`](docs/api/gateway.md) | [`packages/api`](packages/api/src/index.ts), [`services/gateway`](services/gateway) |
| MCP server: `get_budget`, `list_vendors`, `pay_x402`, `delegate_budget`, `hire_agent`, `report` | [`docs/api/mcp.md`](docs/api/mcp.md) | [`packages/mcp`](packages/mcp) |

A taste of the SDK (signers are pluggable; the SDK never takes a private key):
```ts
import { createContext, redelegate, getBudget, payX402 } from "@quartermaster/sdk";
import deployments from "./deployments/44005.json" with { type: "json" };

const ctx = await createContext({ rpcUrl: "https://rpc-test.qday.info", deployments });
const child = await redelegate(ctx, { parent: growthGrant, signer: growth, delegate: research.address,
  cap: 50_000n /* 0.05 tUSD8 */, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400), realm: TREASURY });
console.log(await getBudget(ctx, [child, growthGrant]));        // smallest cap left, blocked reason if any
const paid = await payX402(ctx, "https://…/vendors/marketdata/report", { chain: [child, growthGrant], signer: research });
if (paid.ok) console.log(paid.tx); else console.log(paid.stage, paid.reason);   // plain-language reason
```

## 8. Integration notes

Each note says what we used, what we found and where the code is. The raw findings are in
[`docs/AEVUM_REFERENCE.md`](docs/AEVUM_REFERENCE.md) and the feasibility spikes in [`spikes/`](spikes/).

### Kernel v3.1 (ERC-7579 smart account)
- The treasury is a Kernel v3.1 account with an ECDSA root validator, created straight from the live factory. The
  meta-factory (`0xd703…42d5`) isn't deployed on Aevum, so the ZeroDev SDK needs `useMetaFactory: false`
  ([S1](spikes/S1-kernel-userop/)).
- The stock MetaMask `DelegationManager` **can't be installed as a Kernel executor** (no `onInstall` / `isModuleType`).
  [`KernelDelegationManager`](contracts/src/delegation/KernelDelegationManager.sol) adds four stateless no-op hooks;
  redemption logic is inherited unchanged ([ADR-001](docs/adr/ADR-001-delegation-layer.md), S2).
- Root grants and approvals are ERC-1271 signatures from the treasury: `0x00 ‖ ECDSA` over Kernel's EIP-712 wrapper
  (domain `Kernel` / `0.3.1`). A browser wallet signs it as typed data (`kernelV31TypedData` in
  [`packages/x402-aevum/src/kernel.ts`](packages/x402-aevum/src/kernel.ts)).

### EntryPoint v0.7 and QDay's bundler
- QDay's bundler is Rundler at `https://bundler.qday.info` (`bundler.qday.io` is NXDOMAIN). It estimates correctly
  but, on our tests, **rejects UserOps with factory initCode** ("op code validation error") and **accepts but never
  bundles** UserOps from a deployed Kernel (userOpHash `0xedb6cfbc…595e`) ([S1](spikes/S1-kernel-userop/)).
- **Workaround in production:** treasury UserOps (install executor, revoke, approvals, breaker resets, the setup
  wizard) are relayed by our own EOA calling `EntryPoint.handleOps` directly, with explicit gas.
- `eth_estimateGas` **under-sizes `handleOps`** and the tx reverts `AA95 out of gas`; the outer gas must cover
  verification + call + preVerification gas plus overhead ([S5](spikes/S5-aevum-counters/)).
- Aevum is a legacy-tx chain: pay one flat price (`maxFeePerGas == maxPriorityFeePerGas` ≥ `eth_gasPrice`).

### tUSD8 (Circle FiatToken v2.2)
- The bytes-signature overloads of `transferWithAuthorization` / `receiveWithAuthorization` accept **ERC-1271**
  signatures, so a Kernel treasury can sign gasless transfers ([S3](spikes/S3-erc1271-eip3009/)).
- `EngagementEscrow` pulls a hired agent's fee with `receiveWithAuthorization` signed by the treasury. The EIP-3009
  nonce **is** `engagementId(terms)`, so the CFO's single signature commits to payee, amount, deadline, validator,
  threshold and job hash, and can be used once.
- The facilitator's idempotency key for `eip3009` is the EIP-3009 nonce; before any re-send it reconciles with
  `authorizationState` and the receipt ([`docs/api/facilitator.md`](docs/api/facilitator.md#idempotency)).

### x402 v2
- Our facilitator serves `exact` on `eip155:44005` with two transfer methods: `eip3009` (EOA and ERC-1271 payers) and
  `erc7710` (delegated budgets). Headers `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`.
- Where the spec is silent we chose, and documented: advertising the redeemer in `accepts[].extra.{delegationManager,
  delegate}`, a **DelegationManager allowlist** (a fake manager could fake success while we pay gas), our own
  `erc7710` error codes, and a `settlement_pending` flow ([x402-aevum README](packages/x402-aevum/README.md#wire-choices-where-the-spec-is-silent)).
- An `erc7710` `PAYMENT-SIGNATURE` grows ~2.9 KB per link (14 KB at 3 links, 17 KB at 4, ~32 KB at the 8-link
  maximum), above Node's 16 KB default. Our vendors run with a 64 KB limit (found by the red team, fixed in `bfc37ea`).

### ERC-7710 (MetaMask Delegation Framework)
- Framework `b4b8c41` built with `evm_version = "shanghai"`; all bytecode passes `tools/check-shanghai.mjs`
  (`TSTORE`/`TLOAD`/`MCOPY` are invalid on Aevum).
- Stock enforcers cover target, method, value, lifetime cap, period cap, expiry, call count and redeemer. Ours add
  verified payees, the circuit breaker and purpose tags ([`contracts/src/enforcers`](contracts/src/enforcers)).
- Invariants I1–I7 (caps never exceeded, disabled/expired links block every chain through them, child within parent,
  no tUSD8 leaves except through a valid chain or a root UserOp, every payee verified, tripped breaker means no
  redemption, escrow conserves funds) are fuzzed in [`contracts/test/invariant`](contracts/test/invariant).

### ERC-8004 (Identity, Reputation, Validation)
- Not deployed on Aevum before us. We deployed the `erc-8004-contracts` registries (`b9e466c`, Shanghai, UUPS proxies
  via `HardhatMinimalUUPS`) and registered five agents with `agentWallet` proofs (EIP-712 for vendors, Kernel ERC-1271
  for the treasury) ([S4](spikes/S4-erc8004/)).
- `getSummary` is O(feedback), too heavy per payment, so
  [`VerifiedPayeeRegistry`](contracts/src/payees/VerifiedPayeeRegistry.sol) caches a 0–100 score from curated
  reviewers that anyone can refresh; the enforcer checks `getAgentWallet == payee` plus that cache in O(1).
- The Validation registry releases escrowed fees. Found and fixed before deploy: the escrow treated a bare
  `validationRequest` (response 0) as an answer, which would have allowed an early refund.

### CDK finality (Polygon CDK validium, fork 12)
- Receipts move signed → submitted → sequenced → virtual → **verified** using the `zkevm_*` RPCs. Measured on Aevum:
  ~30 min to virtual and ~77–80 min to ZK-verified ([G2](docs/evidence/G2-44005.md)).
- `zkevm_estimateCounters` crashes ("method handler crashed"), so counter limits can't be pre-checked; we measured
  gas instead ([S5](spikes/S5-aevum-counters/)) and keep chains ≤ 8 links (a 4-link payment is ~885k gas).
- No WebSocket: the indexer polls `eth_getLogs` in ≤ 1,000-block chunks (head lag p95 4.2 s on Aevum).

## 9. Assumptions and limitations

Read these before trusting the system with anything real. A full threat model is being written by the security pass in
[`docs/security/`](docs/security/).

| Area | What to know |
|---|---|
| **Admin powers** | Since 2026-12-01 the treasury (Kernel v3.1, root owner the CFO) owns the DelegationManager (`pause`/`unpause` every redemption; it can't move funds or forge delegations), the VerifiedPayeeRegistry (`setReviewers`) and the ERC-8004 proxies (UUPS upgrades). Each power now needs a treasury UserOp signed by the CFO, not a hot key ([accept UserOp](https://explorer-test.qday.info/tx/0x247ff9d86215f6f10eed561e6ffb6d0d036b40f58ca96be1c970c9ce7262736c)). On mainnet this would be a multisig or timelock. |
| **Registry owners** | The ERC-8004 registries are UUPS proxies owned by the same EOA, so they're upgradeable. `VerifiedPayeeRegistry`'s owner chooses the trusted reviewers; on testnet the reviewer is our own CFO key, so "verified" means "we vouched for it". |
| **Facilitator and relayer** | The facilitator can delay or refuse a payment (censor) but can't redirect one: the leaf is single-use, names the relayer as the only redeemer and fixes the amount, and the facilitator builds the execution itself as `asset.transfer(payTo, amount)`. |
| **Testnet trust** | Agent, CFO, guardian and ops keys are testnet hot keys in encrypted keystores and an envelope-encrypted vault on one Railway service. The judge sandbox issuer is bounded on chain: 1 tUSD8 total, 0.5 per day, verified payees only, expires 2026-12-31. |
| **zkEVM counters** | No counter preflight exists (`zkevm_estimateCounters` crashes). 3-link payments use ~630k gas and 4-link ~885k; the facilitator caps chains at 8 links and refuses settles estimated above 1.5M gas. |
| **Bundler workaround** | Treasury UserOps don't go through QDay's bundler (see §8); our ops EOA calls `handleOps`. The UserOp is still signed by the treasury owner, so the relayer can't change it, but it pays the gas and can censor. |
| **Header sizes** | Deep chains make large `PAYMENT-SIGNATURE` headers (~2.9 KB per link). Any proxy between a buyer and a vendor must accept ≥ 32 KB request headers. |
| **Payee rule granularity** | "Research may buy from data vendors only" is enforced off-chain (Research's catalog). One `VerifiedPayeeEnforcer` deployment can't carry both an ERC-8004 rule and a Merkle rule in the same chain. |
| **Agent cards** | The ERC-8004 agent cards point at the hosted vendors (`<backend>/vendors/<name>`) and the console since 2026-12-01 ([setAgentURI for MarketData](https://explorer-test.qday.info/tx/0x314374fe6775335c2dbd292afe813271a94684d469f99e06ac2fce38770ef8ae)). |
| **Explorer verification** | Aevum's Blockscout verifier is broken, so sources aren't verified there. Deployments record the commit (`7b3c910`, `811dc5c`). |
| **eip3009 payers** | Counterfactual (ERC-6492) smart-account payers aren't supported; the payer must be an EOA or a deployed ERC-1271 account. |
| **Live tree** | A grant that was signed off-chain but never used or registered doesn't appear in the console tree until it is. |
| **Refusals at `/verify`** | Failed settlements reach the watchtower; refusals at `/verify` (no tx) don't yet. |

## 10. Configuration

Each service reads its own env; [`docs/DEPLOY.md`](docs/DEPLOY.md) has the full list, and
[`deploy/env/aevum.env`](deploy/env/aevum.env) / [`deploy/env/fork.env`](deploy/env/fork.env) are working templates.
Secrets are always passed as **file paths** (`*_FILE`, keystore + password file), never as values.

| Variable | Used by | Meaning |
|---|---|---|
| `QM_RPC_URL` | all | HTTPS JSON-RPC (default `https://rpc-test.qday.info`; Aevum has no WebSocket) |
| `QM_DEPLOYMENTS_FILE`, `QM_AGENTS_FILE` | all | `deployments/44005.json`, `deployments/44005.agents.json` |
| `QM_TREASURY` | gateway, watchtower | The Kernel treasury (realm) |
| `QM_RELAYER_KEYSTORE`, `QM_RELAYER_PASSWORD_FILE` | facilitator | Relayer key (encrypted V3 keystore); `FACILITATOR_DEV_PRIVATE_KEY` is accepted on local chains only |
| `QM_FACILITATOR_DB` | facilitator, gateway | Settlement idempotency ledger (SQLite). Never delete it while settlements are pending |
| `QM_RECEIPT_TIMEOUT_MS`, `QM_RECONCILE_INTERVAL_MS` | facilitator | Wait before `settlement_pending` (20 s); reconcile loop (15 s) |
| `QM_SIGNER_MASTER_PASSWORD_FILE`, `QM_SIGNER_VAULT_DIR`, `QM_SIGNER_TX_KEYS`, `QM_SIGNER_POLICIES_FILE` | signer | Vault, which keys may sign allowlisted txs, pre-sign policies |
| `QM_SIGNER_URL`, `QM_SIGNER_TOKEN_FILE` | gateway, agents, MCP | Loopback signer and its bearer token |
| `QM_GATEWAY_ADMIN_TOKEN_FILE` | gateway | Admin routes (kill, approve, runs); off when unset |
| `QM_GATEWAY_LIVE`, `QM_WATCHTOWER_LIVE` | gateway, watchtower | `1` allows broadcasting on 44005 (kills, escrow funding, setup, quarantines) |
| `QM_CORS_ORIGINS`, `QM_GATEWAY_CORS_ORIGINS` | edge, vendors, facilitator, gateway | Console origin(s) |
| `QM_SANDBOX_CAP`, `QM_SANDBOX_TTL_S`, `QM_SANDBOX_DAILY_BUDGET`, `QM_SANDBOX_ROOT_FILE` | gateway | Judge sandbox (0.05 tUSD8, 30 min, 1 tUSD8/day) |
| `DEEPSEEK_API_KEY` | agents, gateway policy assistant | LLM key (in `.env` locally, a platform secret when hosted) |
| `NEXT_PUBLIC_GATEWAY_URL`, `NEXT_PUBLIC_WC_PROJECT_ID`, `NEXT_PUBLIC_REPO_URL`, `QM_PROXY_ALLOW` | console | Gateway origin, WalletConnect id, repo link, x402 proxy allowlist |

Per-service tables: [facilitator](docs/api/facilitator.md#configuration), [gateway](docs/api/gateway.md#configuration),
[MCP](docs/api/mcp.md#configuration), [signer](docs/api/signer.md#run).

## 11. Repository layout and tech

```
contracts/          Foundry, evm_version = "shanghai". src/: KernelDelegationManager, BreakerRegistry, enforcers,
                    VerifiedPayeeRegistry, EngagementEscrow. lib/: forge-std, OpenZeppelin, MetaMask delegation-framework,
                    erc-8004-contracts (submodules). script/: deploy, G1, ERC-8004 deploy and registration
packages/sdk/       @quartermaster/sdk: grants, budgets, pay, approvals, escrow (browser entry point too)
packages/x402-aevum/@quartermaster/x402-aevum: x402 v2 types, client, paywall, facilitator core, ledger
packages/mcp/       @quartermaster/mcp: MCP server (stdio + Streamable HTTP)
packages/api/       @quartermaster/api: zod contract between the console and the gateway
packages/aevum/     Starter-kit helpers: chain config, ABIs, getLogsChunked
services/           facilitator, vendors, gateway, signer, watchtower, indexer, receipts, agents, redteam
apps/console/       Next.js 16 console (landing, Try it, Story, Console, Lab, Directory)
deploy/             Dockerfile, compose, supervisor + edge proxy, Railway/Fly/Vercel config
spikes/             S1–S7 feasibility spikes (code)
docs/               this documentation (index: docs/README.md)
tools/              check-shanghai.mjs (the kit's opcode checker, hardened)
```

| Layer | Tech |
|---|---|
| Chain | QDay Aevum testnet (Polygon CDK validium, fork 12, Shanghai EVM), tUSD8, EntryPoint v0.7, Kernel v3.1 |
| Contracts | Solidity 0.8.23 (0.8.24 for the ERC-8004 registries), Foundry, MetaMask Delegation Framework, erc-8004-contracts, OpenZeppelin, Slither |
| Payments | x402 v2 (`exact`: `eip3009`, `erc7710`), EIP-3009, ERC-1271, ERC-7710 |
| Backend | TypeScript on Node 22, pnpm workspace, Hono, viem, zod, `node:sqlite` |
| Agents | DeepSeek (`deepseek-v4-pro` planner, `deepseek-flash` extractor) via the `openai` SDK, strict tools, quarantined extractor ([ADR-002](docs/adr/ADR-002-llm-provider.md)) |
| Distribution | MCP server (`@modelcontextprotocol/sdk`) |
| Console | Next.js 16, React 19, wagmi, RainbowKit |
| Hosting | Railway (backend, one service behind an edge proxy), Vercel (console); Docker Compose locally |

## 12. Tests

| Package | Kind | Count |
|---|---|---:|
| contracts | unit + fuzz + invariants I1–I7 + ERC-8004 integration (local) | 66 |
| contracts | fork tests against real Kernel v3.1, tUSD8 and the registries | 7 |
| TypeScript packages (13) | unit tests (`pnpm test`), from a fresh clone on 2026-12-03; per-package table in [`docs/EVIDENCE.md`](docs/EVIDENCE.md#test-counts) | 390 (+ 29 fork/live tests that need a chain) |

Live gates on Aevum: [G1](docs/evidence/G1-44005.md) (grant → redelegate → pay → trip → revoke),
[G2](docs/evidence/G2-44005.md) (3-level x402 payment to ZK-verified, replay refused),
[G3 showcase](docs/evidence/showcase-44005.md) (two consecutive unattended passes, 12/12 checks) and
[red team](docs/evidence/redteam-44005.md) (7/7 blocked with reverted txs; cases 8–9 on the
[fork](docs/evidence/redteam-440050.md)), [G4](docs/evidence/G4-44005.md) (landing → settled in 14.4 s),
[soak](docs/evidence/soak-44005.md) (1,050 payments in 26 h; invariants I1–I7 also hold at 100,000 runs, [checklist](docs/security/CHECKLIST.md)).

## 13. Roadmap

| When | What |
|---|---|
| Before judging | Publish `@quartermaster/sdk`, `@quartermaster/x402-aevum` and `@quartermaster/mcp` to npm; announce the public facilitator and registries to Aevum builders; file the bundler and RPC findings with QDay |
| Next | A `createSessionKey()` shim matching QDay's planned SDK API; facilitator `/verify` refusals → watchtower; a SQLite delivery store for merchants; a KMS signer adapter; x402 `batch-settlement` and `auth-capture` |
| With QDay's roadmap | Use QDay's bundler and stablecoin paymaster when they land (treasury UserOps paid in tUSD8); "Q-Seal": co-sign root grants with a hash-based PQ signature (WOTS+ verify measured at 379k gas on Aevum, [S5](spikes/S5-aevum-counters/)), then QDay's ML-DSA-65 hybrid precompile in Phase 2 |
| Mainnet | An audit; redeploy at the same CREATE2 addresses; native-stablecoin support; a hosted control plane (free up to 3 agents; Team $49/month + $5 per active agent) with a capped 10 bps facilitator fee |

## 14. Licenses

Quartermaster is MIT ([`LICENSE`](LICENSE), the starter kit's, kept as required). Every third-party dependency and its
license is listed in [`NOTICE.md`](NOTICE.md). Notable: the MetaMask Delegation Framework is MIT and Apache-2.0; its
`PackedUserOperation` interface comes from eth-infinitism (GPL-3.0, types only); Alto (GPL-3.0) is a dev tool we run in
a spike, never shipped.

Based on Aevum Starter Kit (MIT, PQA Labs).
