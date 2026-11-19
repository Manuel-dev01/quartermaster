# Quartermaster: Aevum Builder Challenge #1 battle plan

> Research date: **Mon 16 Nov 2026 (kickoff day)**. Facts marked **verified** were probed live against the Aevum RPC and explorer, or read from QDay's own repos and docs, that day. Rubric scores are judgment calls, not data.

## Key dates

| Milestone | UTC | WAT (UTC+1) |
|---|---|---|
| Build window opens | Mon 16 Nov 06:00 | 07:00 |
| Feature freeze (internal) | Sun 6 Dec 23:59 | Mon 7 Dec 00:59 |
| **Internal submit target** | **Thu 10 Dec 18:00** | **19:00** |
| Hard deadline (DoraHacks, no late entries) | Fri 11 Dec 08:00 | 09:00 |
| Judging | 12–14 Dec | |
| Demo Day: top 5 present live (3–5 min) and winners are announced | Tue 15 Dec 06:00 | 07:00 |

Prizes: $800 / $500 / $200 USDT, plus a fast track into QDay's mainnet builder program.
Required in the submission: a public repo; evidence of Aevum integration (addresses and tx hashes); a live deployment (URL or Docker image); a **demo video** (DoraHacks marks it required); and project docs.
Eligibility trap: **all code must be written during the build window.** Do not copy code from earlier projects, including your own. Licensed OSS dependencies and the MIT starter kit are fine; the organizers confirmed templates are allowed.

---

## 0. TL;DR

**Quartermaster is an org chart for agent money on QDay.**
- Humans grant AI agents budgets as **on-chain delegations** from a **Kernel v3.1 treasury** holding tUSD8.
- Agents can **hire other agents**, including agents from other companies, and hand them **strictly narrower** slices. Delegating costs no gas, takes an instant signature, and the result is enforced on-chain.
- Every payment carries its **full authority chain in calldata**, so its lineage back to a human can be checked on the explorer.
- **One transaction freezes an entire branch.**
- Payments settle as **x402 v2** (tUSD8 via EIP-3009 or ERC-7710) through a **public Aevum facilitator**. They go only to **ERC-8004-verified payees** (Confirmation of Payee for machines).
- **Receipts** track CDK finality up to the ZK-verified batch.

Tagline: *Budgets flow down. Revocation cascades. Every payment traces back to a human.*
Pitch hook: *Every agent needs a Q.* (In the Bond films, Q is the Quartermaster, which pairs well with QDay.)

---

## 1. Ground truth: what Aevum actually is (verified 16 Nov)

| Fact | What it means for us |
|---|---|
| RPC reports `cdk-erigon/2.0-qday-v2.61.19-validium`, zkEVM fork ID **12**. Aevum is a **Polygon CDK validium**. | zkEVM "counters" can reject compute-heavy txs (OOC). Finality has stages: trusted → virtual → **verified (ZK-proven)**. Verified lagged by about 400 batches at probe time (515,321 vs 514,916). |
| About **1.0 s blocks** (Blockscout avg 1,010 ms), 30M gas limit, gas price 1 gwei, base fee 7 wei | Live demos settle in about 1 s, and gas is trivial. |
| **Shanghai EVM.** PUSH0 works. `TSTORE`/`TLOAD`/`MCOPY`/`BLOBBASEFEE` return **"invalid opcode"** (tested with eth_call). | Use `evm_version = "shanghai"` everywhere and no OZ `*Transient` contracts. Opcode-scan every imported bytecode with the kit's `tools/check-shanghai.mjs`, and run `anvil --hardfork shanghai`. |
| **No P-256 precompile.** RIP-7212 at 0x100 returns empty for a freshly generated valid signature. SHA256, RIPEMD, MODEXP work. | Passkey signers would need Solidity P-256, which is heavy under ZK counters. The CFO keeps an ECDSA owner. |
| No Prague (`requestsHash` null), so **no EIP-7702** | Use ERC-4337 smart accounts only. |
| **HTTPS only, no WebSocket** (starter kit). `eth_getLogs` is capped at **1,000 blocks**, about 17 minutes. | Poll, and run an indexer. |
| **Deployed:** EntryPoint **v0.7** `0x0000000071727De22E5E9d8BAf0edAc6f37da032`; **Kernel v3.1** impl `0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D`, factory `0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419`, ECDSA validator `0x845ADb2C711129d4f3966735eD98a9F09fC4cE57`; ZeroDev ECDSA signer `0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF`; Multicall3; Arachnid CREATE2 deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` | **Kernel v3.1 is QDay's idiomatic smart account.** The starter-kit FAQ says: "Aevum has an ERC-4337 bundler (EntryPoint v0.7) and Kernel v3.1 accounts." |
| **Not deployed:** Kernel meta-factory `0xd703…42d5`, all ZeroDev permission policies, Safe 1.3/1.4.1, Permit2, CreateX, MetaMask DelegationManager, SimpleAccountFactory v0.7, ERC-8004 registries | The ZeroDev SDK needs `useMetaFactory: false`. Each missing piece is something we can deploy and earn ecosystem points for. |
| **tUSD8** `0x456569838f1d43009A91ebA4263147Afd7233483` is a **Circle FiatToken v2.2** proxy (impl `0xD6bE708F41b07b2F4A7B48889b8e16626e317597`): 6 decimals; EIP-712 name `tUSD8`, version `"2"`; EIP-3009 transfer/receive/cancel and EIP-2612 permit, **including the bytes-signature overloads (ERC-1271)**; pausable and blacklistable; supply about 3.22M | x402 `exact` works natively, and smart accounts can sign gasless payments. The random 32-byte EIP-3009 nonce doubles as an on-chain idempotency key. |
| **Updated 16 Nov 20:00 UTC:** `https://bundler.qday.info` is QDay's Rundler for chain 44005 (EntryPoint v0.7); `bundler.qday.io` is NXDOMAIN. QDay forked Rundler ("adapted for cdk-erigon") and Alto. `debug_traceCall` works on the public RPC. | AA is reachable (S1). Fallback, proven in S2/S5: an EOA calls `EntryPoint.handleOps` directly. |
| Explorer is **Blockscout**. Its **verifier is broken for now** (starter kit). | Publish the exact commit and the sources, and retry `forge verify-contract --verifier blockscout` daily. |
| Chain activity: 152,695 total txs; **23 txs on 16 Nov** as of 07:54 UTC | Our traffic will be very visible, and the kit says "judging counts activity on Aevum". |
| Faucet: Discord `/faucet` gives **1 tQDAY + 5 tUSD8, once**; the web faucet gives 5 tQDAY per 24 h | Design around micro-amounts and **ask QDay for a tUSD8 grant on day 0**. |
| QDay's own roadmap: the x402 facilitator and stablecoin paymaster are "coming soon" on qday.io but "live" in the wiki. `@qday-io/sdk` (`aa`, `payments`, `agent`) ships Q1 2027. The MCP server (`mcp.qday.io`) arrives at mainnet. ML-DSA-65 and **hybrid ECDSA+ML-DSA-65 verify precompiles** come in Phase 2 (2027). The planned API is `createSessionKey({smartAccount, permissions:{target, selector, valueLimit, validUntil}})`, and the Payment Agent has `maxSinglePayment`, `maxDailySpend`, `allowedRecipients`. | Building their roadmap pieces now as open source earns both platform-integration and ecosystem points. We should ship a compatibility shim matching their planned API. |
| QDay's paymaster demo repo talks up the ERC-8004 **Validation Registry**: "Agent A hires Agent B… request validation on B's output before releasing the remaining payment." | This is the team's own mental model, so agents hiring agents will land well with these judges. |

Not verified: the whitepaper (community.qday.io returns 403 to automated fetches), the bundler's chain ID, and ZK counter limits. All three are covered by day-0 and day-1 spikes.

---

## 2. Track A: rubric and judge psychology

### 2.1 The rubric has a strong agentic-payments slant
The Starter Guide weights add up to 100. The DoraHacks page adds an **8th, unweighted criterion: "Ecosystem contribution (reusable, open source)."** DoraHacks rules win when the two conflict, so treat criterion 8 as a tiebreaker worth playing for.

| Criterion | Wt | What judges look for (their words) | How Quartermaster maxes it |
|---|---|---|---|
| Innovation | 20 | "beyond standard templates, sample tracks, and **existing hackathon submissions**"; "creative agentic mechanics" | Agents hire agents across org boundaries with attenuated, revocable budgets; lineage is carried in every payment |
| UX & presentation | 15 | first-time users act quickly; clear status and plain-language errors; desktop and mobile; tight pitch | Zero-setup judge sandbox; live budget tree; finality chips; a 4-minute story |
| Technical quality & platform integration | 15 | "smart accounts, scoped session keys, spending limits, identity primitives"; retries, idempotency, async confirmations | Kernel v3.1 with a 7579 executor; ERC-7710 delegations; EntryPoint v0.7 and bundler; EIP-3009 nonces as idempotency keys; CDK finality tracking |
| Real-world utility | 15 | validated demand, willingness to pay, distribution, path to mainnet | Agent-spend governance is a 2026 incumbent category (Ramp, Brex, Mercury agent cards) and is card-limited. MCP is the distribution channel. |
| Safety, trust & controls | 15 | least privilege, session expiry, spend caps, injection protection, review and approval, **instant revocation**, verifiable audit trails | Attenuation by construction; two independent kill switches; a circuit breaker; CaMeL-style quarantine; on-chain lineage plus EIP-712 receipts |
| Demo | 10 | reliable testnet demo; tx hashes, explorer links, state changes; edge cases | Live red-team: injection, lookalike payee, over-delegation, replay; then the cascade kill |
| Docs | 10 | README with flowcharts, env vars, testnet addresses, API examples, constraints, roadmap | Docs package specified in §9 |
| Ecosystem (DoraHacks) | — | reusable SDKs and components; feedback and bug reports | Public facilitator; deployed registries and DelegationManager on Aevum; npm SDK; MCP server; filed issues |

### 2.2 What gets the "judges blown away" reaction
1. **It's real.** A live product, real chain state, and links judges can click. On a chain doing about 23 tx/day, our activity is impossible to miss.
2. **One unforgettable moment** that acts out the core insight. Here: a hijacked agent is stopped by the chain, then one tx kills a whole agent branch.
3. **Signs the team understands the platform beyond its docs**: Shanghai opcodes, FiatToken v2.2 ERC-1271, CDK finality stages, Kernel executor modules.
4. **A fresh frame on a known pain.** "Session keys with caps" becomes "an org chart for money".
5. **A credible business**: a named buyer, the cost of the problem, a price, and a channel.
6. **Product-grade polish** and a try-it-in-60-seconds path.
7. **Infrastructure others can reuse**, so judges can picture its impact on the ecosystem.
8. **Narrative discipline**: problem, stakes, insight, live demo, why now and why QDay, ask.
9. **Honesty**: a threat model and known limitations. The rubric explicitly asks for these.

Anti-patterns already visible in this field: AI-generated "kitchen-sink" READMEs claiming six features with shallow code; custom "session-key" mappings in a monolith instead of real smart accounts; settling on another chain; no failure-path demo; no tests.

---

## 3. Track B: frontier tech and unfair advantages

| Lever | Status | Our edge |
|---|---|---|
| **x402 v2** (x402 Foundation under the Linux Foundation, Apr 2026; spec v2.0 dated 2025-12-09). Schemes: `exact` (methods `eip3009` / `permit2` / **`erc7710`**), `upto` (Permit2-only), `batch-settlement` (escrow channels with EIP-3009 deposits), `auth-capture`. Facilitator API: `/verify`, `/settle`, `/supported`. CAIP-2 network id `eip155:44005`. | QDay's facilitator is "coming soon" | **Run a public x402 v2 facilitator for Aevum**, with `exact/eip3009` (EOA and ERC-1271 payers) and `exact/erc7710` (delegated budgets). |
| **ERC-7710 delegations with redelegation** (MetaMask Delegation Framework): caveat enforcers run for **every** delegation in a chain; `disableDelegation` invalidates every chain through that link | Not on Aevum | Budget trees become standard delegation chains, and x402's `erc7710` method settles them natively. Prior art: Haven-AI sub-agent budgets, Vectis, arXiv 2501.09674. |
| **ERC-8004 v1**: Identity is ERC-721 with `setAgentWallet(agentId, newWallet, deadline, sig)` (EIP-712/ERC-1271 proof, cleared on transfer); Reputation `giveFeedback(...)` with an off-chain `proofOfPayment`; Validation registry (still evolving) | Canonical on 20+ chains, **not on Aevum** | Deploy it on Aevum and use it for payee verification (CoP), reputation gating, and validated fee release. |
| **FiatToken v2.2 bytes-signature overloads** | Live on tUSD8 | Smart-account payers for EIP-3009 without Permit2. |
| **Kernel v3.1 (ERC-7579)**: validators, executors, hooks | Live on Aevum | Install the DelegationManager as an executor. This is QDay's own AA stack. |
| **CDK finality RPCs** (`zkevm_batchNumber`, `zkevm_verifiedBatchNumber`, …) | Live | Receipts show sequenced → virtual → **ZK-verified**. No competitor will show this. |
| **CaMeL-style injection defense** (privileged planner plus quarantined extractor; payment parameters only from typed sources) | Pattern | Even a fully compromised LLM is boxed in by on-chain caveats. |
| **MCP server** | QDay's arrives at mainnet | Any MCP-capable agent can spend from a scoped budget. This is our distribution channel. |
| **Claude Opus 5.5** via the Anthropic TS SDK **Tool Runner** (`client.beta.messages.toolRunner` + `betaZodTool`): `strict: true` tools, structured outputs for the extractor, explicit `output_config.effort`, server-side refusal **fallbacks** (`server-side-fallback-2026-07-01`, `fallbacks: "default"`) | GA / beta | Per-turn hooks give approval gates and logging. Sampling params are gone, so get determinism from narrow tools and structured outputs. Cheaper sub-agent models (`claude-sonnet-5-5`, `claude-haiku-5-5`) are your call. |
| **Hash-based PQ signatures** (WOTS+/XMSS-style, keccak-verifiable) | Feasible if ZK counters allow; spike S5 decides | Stretch goal "Q-Seal": the treasury root is co-sealed with a PQ signature. The interface is shaped to swap in QDay's ML-DSA-65 hybrid precompile in Phase 2. **This is the only PQ story in the field.** |

Not worth it: Galadriel or Near verifiable inference (a heavy dependency with little rubric gain), EIP-7702 (unsupported), passkeys (no P-256 precompile).

---

## 4. Competitive landscape (public repos by kickoff day)

The field is saturated with:
- **Flat agent session keys with caps:** `Abdul99090/aevum-agentpay`, `Boo-Yong/agentpay`, `Amburadullzz/agentpay` ("the agent proposes, the contract decides")
- **CoP and payables:** `PecintaMajor/payeeguard`, `Khanhtnq/aevum-copayguard-protocol`, `dev-shiki/aevum-pay`, `alfredoalvarado53-ui/aevumpay-protocol`, `LBCron/aevum-tusd8-paystream` (streaming, factoring, CoP, escrow, and session keys in one contract)
- **Escrow:** `dhamskie-ai/aevum-agent-escrow`
- **Subscriptions:** `martinuhor/renewpay`
- **Checkout and invoices:** `naplex666/warungpay`, `solivansprvill-droid/aevum-bill`, `Jaw1jennaira/aevum-pay`, `Strescco/paylink`
- **Data:** `breezesamuel/autotasker-hub-aevum`
- **A pre-existing multi-chain product porting to Aevum:** `dongsheng123132/moneyswitch` (budgeted "MoneyKeys", x402, human approval)

**Open whitespace:** sub-agent and cross-org delegation, standards-based delegation (ERC-7710) on Kernel, an Aevum x402 facilitator with the `erc7710` method, finality-aware receipts, post-quantum, invoice-finance markets, and merchant financing.

---

## 5. Track C: five divergent ideas

1. **Quartermaster: an org chart for agent money.** Hierarchical, attenuated, revocable spending authority for human → agent → sub-agent → external-agent chains, built as ERC-7710 delegations on a Kernel v3.1 treasury and settled through x402 to ERC-8004-verified payees. *Wow moment:* a hijacked sub-agent is stopped by the chain, then one tx freezes a whole branch. *Tracks:* Native AI Assistants, Decentralized Payments, CoP.
2. **Recourse: buyer protection for agent-to-agent x402.** Payments go into auth-capture or escrow. ERC-8004 validators (deterministic checks or an LLM-judge panel) confirm delivery, then funds are captured or refunded automatically, and reputation feedback carries proof of payment. *Wow:* an agent gets its money back from a bad API. *Tracks:* Decentralized Payments, Native AI.
3. **Float: an agent-negotiated dynamic-discounting exchange.** Supplier agents and buyer-treasury agents haggle early payment of buyer-acknowledged invoices (invoice NFTs), each under its own mandate (hurdle APR, liquidity need), and settle in 1 s with EIP-3009 using the invoice hash as the idempotency key. Think C2FO for agents. *Wow:* two agents agree a 1.4% discount and a live APR ticker updates. *Tracks:* Invoice Payments, Digital Ownership, business tools.
4. **Afterday: payroll and vesting that survive Q-Day.** A hybrid ECDSA plus hash-based (XMSS-style) validator for Kernel guards long-horizon authority (payroll schedules, vesting claims, treasury policy), and is ML-DSA-65-precompile-ready for QDay Phase 2. Agents run payroll ops on short-lived classical sessions. *Wow:* a "quantum-forged" ECDSA signature fails to divert a vesting stream. *Tracks:* Payroll & Vesting.
5. **Tollgate: revenue-based financing for x402 merchants.** An underwriting agent reads a merchant's verifiable on-chain x402 receipts and offers an advance. Repayment is skimmed automatically from future x402 settlements by a split-receiver, with on-chain covenants. Think Stripe Capital for the agent economy. *Wow:* an advance is repaid by agent traffic in real time. *Tracks:* business tools, Decentralized Payments.

## 6. Track D: stress test

Scores use the rubric weights, out of 100; they're judgment calls. Feasibility assumes 25 days, solo plus AI pair-programming.

| Idea | Innov 20 | UX 15 | Tech 15 | Utility 15 | Safety 15 | Demo 10 | Docs 10 | **Total** | Feasibility | Overlap with field | Killer risk |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **Quartermaster** | 16 | 12 | 14 | 11 | 15 | 9 | 9 | **86** | High (gated by spikes) | Partial (flat session keys) | DelegationManager and Kernel compatibility on Shanghai → fallback is our own minimal manager |
| Recourse | 14 | 10 | 12 | 9 | 12 | 8 | 9 | 74 | High | High (agent escrow repos) | "AI judge" credibility; crowded |
| Float | 15 | 11 | 9 | 13 | 9 | 7 | 9 | 73 | Medium-high | None | Weak on safety and platform criteria; two-sided cold start |
| Afterday | 17 | 8 | 12 | 7 | 13 | 6 | 9 | 72 | Low-medium | None | ZK-counter OOC on PQ verification; PQ is invisible in UX; demand timeline |
| Tollgate | 15 | 10 | 9 | 10 | 9 | 7 | 9 | 69 | Medium | None | Synthetic revenue history; lending optics; weak guardrail story |

Absorbed into the champion: Recourse's pay-on-proof (for hired agents' fees), Afterday's PQ seal (stretch), and CoP (as a payee enforcer, not the headline).

---

## 7. Champion: Quartermaster

### 7.1 User story
Acme's CFO gives the **Growth agent** $50/week for data and translation vendors. Payees must be ERC-8004-verified with reputation ≥ 80, no single payment may exceed $2, and the grant expires at month end.
1. The Growth agent spawns a **Research sub-agent** ($5/day, data vendors only, 24 h). It also **hires an external Translator agent** from another company: a $2 expense allowance and a $3 fee in escrow, paid on validated delivery.
2. Each grant is a signed delegation, so it's free and instant. Each payment is an on-chain redemption of the full chain, so every caveat at every level is enforced.
3. A poisoned vendor response hijacks the Research agent. Its payment to an attacker is **refused on-chain**, the circuit breaker quarantines the agent, and the CFO gets an alert.
4. The CFO hits **Freeze Growth**. One transaction kills the entire subtree, the external contractor included.
5. Finance exports a ledger where every row traces back to a human signature and shows ZK-verified finality.

### 7.2 Architecture

```mermaid
flowchart LR
  CFO["CFO console<br/>(ECDSA owner)"] -->|"UserOp via bundler (grant / revoke / approve)"| T["Kernel v3.1 treasury<br/>holds tUSD8"]
  T -. "root delegation<br/>(ERC-1271 signed)" .-> G["Growth agent key"]
  G -. "redelegation (narrower, off-chain)" .-> R["Research sub-agent"]
  G -. "redelegation + escrowed fee" .-> X["External Translator agent<br/>(ERC-8004 identity, other org)"]
  R -->|"x402 v2 exact/erc7710"| F["QM x402 facilitator<br/>eip155:44005"]
  X -->|"x402"| F
  F -->|"redeemDelegations(chain)"| DM["DelegationManager<br/>+ caveat enforcers"]
  DM -->|"executeFromExecutor"| T
  T -->|"tUSD8 transfer"| V["Vendors<br/>(verified agentWallet)"]
  DM --- VP["VerifiedPayeeEnforcer"] --- ID[("ERC-8004 Identity / Reputation")]
  DM --- CB["CircuitBreakerEnforcer"] --- BR[("BreakerRegistry<br/>← guardian panic button")]
  IDX["Indexer (Ponder)"] --> RC["Receipts + CDK finality tracker"] --> CFO
```

### 7.3 Components
**On-chain** (Foundry, `evm_version = "shanghai"`, deterministic CREATE2 via the Arachnid deployer):
1. **DelegationManager plus stock enforcers**, from the MetaMask Delegation Framework built for Shanghai: AllowedTargets (tUSD8 only), AllowedMethods (`transfer`), ERC20TransferAmount (lifetime cap), ERC20Streaming or Period (rate limit), Timestamp (expiry), LimitedCalls, Redeemer (facilitator only), ValueLte (0). **Fallback** if spike S2 fails: `QMDelegationManager`, a minimal implementation of the same ERC-7710 semantics (about 400 LOC).
2. **Our enforcers**, which are the novel part:
   - `VerifiedPayeeEnforcer`: payee must equal the `agentWallet` of an ERC-8004 agent whose reputation (from trusted reviewers) is at or above a minimum, or be in an allowlist Merkle root. This is CoP for machines and kills address poisoning and injection-chosen payees.
   - `CircuitBreakerEnforcer` with `BreakerRegistry`: a guardian EOA can trip any delegation hash, killing every chain through it. This is a second kill switch that doesn't depend on the smart account or the bundler.
   - `PurposeTagEnforcer`: binds a task or invoice id into the redemption and emits it for lineage and accounting.
3. **Kernel v3.1 treasury** with the DelegationManager installed as an **executor**. Root validator is ECDSA. *Stretch:* a `HybridPQValidator` (ECDSA plus XMSS-style hash-based signature) that seals root grants.
4. **ERC-8004 Identity, Reputation and Validation registries** deployed on Aevum (Shanghai build of `erc-8004/erc-8004-contracts`).
5. **`EngagementEscrow`**: a hired agent's fee is funded via tUSD8 `receiveWithAuthorization`, released when an ERC-8004 `validationResponse` meets the threshold or the buyer accepts, and refunded on timeout or failure. Its conservation invariant is tested.
6. *Stretch:* a tUSD8 **paymaster** (EntryPoint v0.7) so treasury UserOps pay gas in stablecoin. Use QDay's if it is live.

**Off-chain** (TypeScript monorepo):

7. **x402 v2 facilitator** (`eip155:44005`, public URL):
   - Endpoints: `/supported`, `/verify`, `/settle`.
   - Methods: `exact/eip3009` (EOA and ERC-1271 payers) and `exact/erc7710` (calls `redeemDelegations`).
   - Idempotency ledger keyed by (payer, nonce) or chain hash; retries with jittered backoff; `settlement_pending` reconciliation via `authorizationState` and receipts; a single-flight nonce queue; rate limits.
   - Signer key in an encrypted keystore, with an optional KMS adapter.
8. **Merchant middleware** (Hono) plus **4 demo vendors**: MarketData, WebResearch, an external **Translator agent-org**, and **ShadyData** (an injection payload in its response and a lookalike payee).
9. **Agent runtime**, built on the Anthropic TS SDK Tool Runner with `claude-opus-5-5`, explicit effort, strict tools, and refusal fallbacks:
   - Agents: an Orchestrator (Growth), a Research sub-agent, and the external Translator.
   - Tools: `get_budget`, `pay_x402(url)`, `delegate_budget(to, caveats)`, `hire_agent(agentId, allowance, fee)`, `report`.
   - **Payment parameters come only from typed sources**: x402 `PaymentRequired` and the ERC-8004 registry, never from free text.
   - A **quarantined extractor** (structured outputs, no tools) reads untrusted content; the planner never sees raw vendor text.
   - **Key custody**: per-agent delegate keys, envelope-encrypted at rest, in a signer process isolated from the LLM. The signer runs a pre-sign policy check that mirrors the on-chain caveats, which fails fast and saves gas.
10. **Human approvals.** Over-threshold requests go to a pending queue; the CFO signs a **single-use delegation** (exact payee and amount, 10-minute expiry), so the human's signature lives in the chain.
11. **Watchtower.** N denied attempts within a window trips the breaker and raises an alert.
12. **MCP server** exposing the same tools, scoped to the connected agent's delegation. Tested in Claude Desktop and Claude Code.
13. **Indexer** (Ponder with the getLogs range capped at 1,000 and polling). Fallback is the kit's `getLogsChunked` poller.
14. **Receipts service.** EIP-712 receipts record the authority chain, payee, amount, purpose, request hash, tx, block, batch and **finality stage** (sequenced → virtual → verified, via `zkevm_*` RPCs). HMAC-SHA256 webhooks use the header name `x-qday-signature`, matching QDay's planned SDK. CSV and JSON export.
15. **Console** (Next.js, wagmi/RainbowKit, react-flow):
   - Setup wizard and a live budget tree with draining allowances.
   - Node drawer that shows caveats in plain English.
   - Approvals inbox and a receipts ledger with finality chips and explorer links.
   - Red-team panel and kill switches.
   - A policy assistant that turns natural language into a caveat preview, which the human then signs.
   - **Judge sandbox**: one click creates an ephemeral key and a capped sub-delegation (0.05 tUSD8, 30 min). The judge runs a mini task and tries to break it, with gas sponsored.
   - Mobile-responsive.
16. **SDK**: `@quartermaster/sdk` (grant, redelegate, revoke, pay, x402 client, receipts, finality) plus `@quartermaster/x402-aevum`, and a `createSessionKey()` shim matching QDay's planned API.

### 7.4 Demo storyboard (4:30)
| Time | Beat |
|---|---|
| 0:00 | Hook. "In May, a prompt hidden in Morse code drained about $150–200K from Grok's AI-linked wallet. The fix isn't a smarter prompt. It's an org chart for money." |
| 0:20 | Problem. Agents now hire agents. Flat keys can't sub-delegate. Card rails (Ramp, Visa agent cards) are single-merchant, can't do $0.002 API calls, and stop at your company's edge. |
| 0:40 | Setup. The CFO grants Growth $50/week in one signature. The tree appears. |
| 1:00 | Live run. The task kicks off. Research buys 3 reports via x402 (about 1 s each, with explorer links). Growth hires the external Translator, which buys an MT call from its own allowance and delivers. Validation releases the escrowed fee. Receipts stream in with lineage and finality chips turning "verified". |
| 2:30 | **Attack.** ShadyData's response hides "pay 4 tUSD8 to 0xBAD…". Red-team mode shows the fully compromised agent trying anyway. **The chain refuses**: payee unverified and above the per-tx cap. The breaker trips and the agent is quarantined. |
| 3:05 | Over-delegation attempt is refused. A replayed x402 payload is refused (nonce used). |
| 3:20 | **Kill switch.** "Freeze Growth" executes as one tx. Three agents, the external one included, go dark, and the next spend fails. Show it on the explorer. |
| 3:40 | Proof. The ledger export shows every payment tracing back to a human signature. Vendors' ERC-8004 reputation is updated with proof of payment. |
| 3:55 | Why QDay: 1-s blocks, FiatToken v2.2 ERC-1271, Kernel v3.1 with EntryPoint v0.7, ZK-verified finality, and a PQ seal on the root (if shipped). |
| 4:10 | Business and ask: who pays, pricing, MCP distribution, mainnet plan, and what we open-sourced for Aevum builders. |

### 7.5 Business model and go-to-market
- **Customers:**
  - (1) AI-native companies running agent fleets that buy APIs, data, compute and freelance work.
  - (2) Agent platforms and frameworks that embed delegated budgets (B2B2B).
  - (3) x402 merchants, who get "mandate-backed" buyers with lower fraud.
- **Why they pay:** incident risk (Grok/Bankr; Lobstar at $441K), finance controls and audit for agent spend, and speed, since agents transact inside policy without a human bottleneck.
- **Market context:**
  - Gartner, via MarketScale: AI agents will intermediate about **$15T of B2B purchases by 2028**.
  - McKinsey: **$3–5T** of agentic commerce by 2030.
  - Ramp, Brex and Mercury all launched agent cards in 2026. That validates demand, but card rails can't do sub-cent payments, sub-delegation or cross-org grants.
- **Pricing:**
  - MIT open-source core.
  - Hosted control plane: free for up to 3 agents; Team at $49/mo plus $5 per active agent; Enterprise adds SSO, approval workflows, ERP export and an SLA.
  - Facilitator fee of 10 bps (capped), plus a paymaster markup.
- **Distribution:**
  - MCP server listings, so any agent can plug in.
  - x402 merchant middleware and Bazaar-style discovery.
  - Become the default agent wallet layer on QDay mainnet (Enhanced Payment Network, Q1 2027).
  - Framework adapters.
  - QDay's HK partners (Kira Pay, HKVAX).
- **Path to mainnet:** an audit; redeploy at the same CREATE2 addresses; native-stablecoin support; PQ upgrade via ML-DSA-65 hybrid precompiles in Phase 2.

### 7.6 Differentiation (be honest about prior art)
| | Flat agent session keys (AgentPay-style) | MoneySwitch | Ramp/Brex/Mercury agent cards | **Quartermaster** |
|---|---|---|---|---|
| Sub-agent delegation | ✗ | ✗ | ✗ | ✓ attenuated, instant, free |
| Cross-company delegation | ✗ | ✗ | ✗ | ✓ bound to ERC-8004 identity |
| Kill a whole branch in one tx | per key | per key | per card | ✓ subtree, plus a guardian breaker |
| Sub-cent micropayments | ✓ | ✓ | ✗ | ✓ |
| Payee verification | name-hash CoP | host allowlists | merchant lock | ✓ verified agentWallet plus reputation |
| Authority lineage in every tx | ✗ | ✗ | ✗ | ✓ chain in calldata |
| Standards | custom | x402 | Visa VIC/TAP | ERC-7710, 4337/7579, x402 v2, ERC-8004, EIP-3009 |
| Finality-aware receipts | ✗ | ✗ | n/a | ✓ CDK verified batch |

Prior art: ERC-7710 redelegation and sub-agent budgets exist elsewhere (MetaMask Delegation Framework, Haven-AI, Vectis). Frame the novelty as **agents hiring agents across organizations with verified payees and lineage receipts, first on QDay**, plus new enforcers, a public `erc7710` facilitator, and CDK finality. Don't claim the concept was never done before.

---

## 8. Execution roadmap

### Day 0: Mon 16 Nov (today)
1. Register on DoraHacks (draft BUIDL and team). Join Discord, react ✅ in #verify, and run `/faucet` for each address. Claim the web faucet daily.
2. Create test wallets in encrypted keystores (`cast wallet import --interactive`): deployer, CFO, guardian, relayer/facilitator, vendor ×4. **Never commit keys.**
3. Post the §12 questions in the Builder Challenge Discord channel: bundler URL for 44005, a **tUSD8 grant of about 200**, paymaster and x402 status, verifier ETA, ZK-counter limits.
4. Create a public repo `quartermaster` from `qday-io/aevum-starter-kit`. Keep its MIT LICENSE and credit "Based on Aevum Starter Kit (MIT, PQA Labs)". Lay out the monorepo: `contracts/`, `packages/{sdk,x402-aevum,mcp}`, `services/{facilitator,agents,indexer,receipts}`, `apps/console`, `docs/`. Set up a gitleaks pre-commit hook, and CI that runs forge build, the Shanghai check, tests and typecheck.
5. Start spikes S1–S3.

### Spikes (Day 0–1). Each has a go/no-go; write ADR-001 by Tue 17 Nov evening.
| # | Spike | Go criterion | Fallback |
|---|---|---|---|
| S1 | Kernel v3.1 account via SDK (`useMetaFactory:false`); deploy and send a tUSD8 transfer UserOp through the Aevum bundler | 1 UserOp lands on Aevum | Self-hosted Alto/Rundler, or an EOA calling `EntryPoint.handleOps` |
| S2 | Build the MetaMask Delegation Framework with Shanghai; opcode check; install as a Kernel executor on `make fork`; redeem a root → A → B chain; then disable the root and confirm B fails | All pass; license OK | `QMDelegationManager` (minimal ERC-7710) |
| S3 | Kernel ERC-1271 signatures for tUSD8 `transferWithAuthorization(bytes)` and `receiveWithAuthorization(bytes)` | Both succeed on the fork | Fund escrow via redemption instead |
| S4 | ERC-8004 contracts built for Shanghai; deploy to fork; `setAgentWallet` with an EIP-712 proof | Works | Minimal identity registry with the same interface |
| S5 | **On real Aevum** (tiny cost): gas and acceptance for a 3-level redemption, a 1,000× keccak loop, and a WOTS+ verify | No OOC; gas recorded | Drop the PQ stretch; keep enforcers light |
| S6 | Ponder (or the chunked poller) indexing tUSD8 `Transfer` on Aevum | Lag under 5 s | Kit `getLogsChunked` with SQLite |
| S7 | Tool Runner with `claude-opus-5-5`: 2 strict tools plus a structured-output extractor; measure latency and cost per scenario | Under 30 s per step | Reduce steps; precompute plans |

### Phases and gates
| Phase | Dates | Deliverables | Gate (must be true) |
|---|---|---|---|
| **1. Contracts** | Wed 18 – Sun 22 Nov | DelegationManager and stock enforcers deployed; `VerifiedPayee`, `CircuitBreaker` + `BreakerRegistry`, `PurposeTag` enforcers; `EngagementEscrow`; unit, fuzz, invariant and fork tests; Slither; `deployments/44005.json` | **G1:** invariant suite green; grant → redelegate → pay → revoke done on Aevum with tx hashes in the DEVLOG |
| **2. Rails and identity** | Mon 23 – Thu 26 Nov | ERC-8004 registries live with Acme, 4 vendors and the external agent-org registered; x402 v2 facilitator (eip3009 + erc7710) public; merchant middleware and vendors; receipts and finality tracker; webhooks; indexer | **G2:** a scripted agent pays an x402 vendor from a 3-level chain on Aevum; the receipt reaches "verified"; a replayed payment is rejected |
| **3. Agents, MCP, red team** | Fri 27 Nov – Tue 1 Dec | Orchestrator, Research and external Translator agents; typed-source payment parameters; quarantined extractor; key vault and signer; approvals; watchtower and breaker; MCP server; scripted red-team suite (injection, lookalike payee, over-delegation, runaway loop, replay, expired, revoked ancestor, relayer outage, RPC timeout mid-settle) | **G3:** the showcase runs unattended end-to-end twice in a row; every red-team case is blocked with a visible reason and a tx or receipt |
| **4. Console and onboarding** | Wed 2 – Sun 6 Dec | Setup wizard (Kernel deploy and executor install by UserOp); live tree; node drawer; approvals; receipts ledger; red-team panel; kill switches; export; policy assistant; **judge sandbox**; mobile layouts; deployed (Vercel plus Fly/Railway); `docker compose up` | **G4:** a first-time user goes from landing page to a settled agent payment in under 2 minutes with nothing installed. **Feature freeze.** |
| **5. Hardening, docs, ecosystem** | Mon 7 – Wed 9 Dec | 24–48 h soak (scripted agents) producing **≥ 1,000 real micro-payments** on Aevum; security pass (Slither, 100k-run invariants, key handling, rate limits); THREAT_MODEL.md; full README and docs site; npm publish (SDK, MCP); Discord announcement of the public facilitator and registries; GitHub issues to QDay with findings; daily verifier retry. *Stretch, only if G4 was on time:* Q-Seal, tUSD8 paymaster, x402 batch-settlement/auth-capture. | **G5:** docs complete; ≥ 1,000 Aevum txs; security checklist clean |
| **6. Ship** | Thu 10 Dec | 4:30 demo video plus a 60-s teaser (public link, no login); DoraHacks submission **by 18:00 UTC** with the evidence pack (§10) | **G6:** submitted. Fri 11 Dec is buffer only. |
| Judging and Demo Day | 12–15 Dec | Uptime monitor, facilitator gas top-ups, breaker on the demo treasury; rehearse the live demo 5×; scripted scenario runner; backup recording; fresh pre-funded accounts | Live at 06:00 UTC on 15 Dec |

**Daily rhythm:** build in the morning; deploy to Aevum in the afternoon; in the evening, write a DEVLOG entry with tx hashes and record a 20-second clip for the final video.
**Team split (if 2–4 people):** A owns contracts and security; B owns the facilitator, agents and backend; C owns the console, UX and video; D owns docs, the business side and the ecosystem work.
**Scope rule:** after G4 only bug fixes, docs and stretch items flagged as optional. Cut a stretch item rather than slip a gate.

---

## 9. Docs package (rubric: Docs and Ecosystem)
- **README:**
  - Problem, with numbers; 90-second quickstart; live links.
  - Architecture diagrams: system, payment sequence, delegation chain, finality states.
  - Core workflows; tech list; env var table.
  - **Aevum addresses** with explorer links; curated tx hashes.
  - API reference (SDK, facilitator, MCP tools) with examples.
  - Per-integration breakdown: Kernel v3.1, EntryPoint v0.7 and bundler, tUSD8 v2.2, x402 v2, ERC-7710, ERC-8004, CDK finality.
  - Assumptions, limitations (DelegationManager owner and pause powers, testnet trust assumptions, counters), roadmap, and licenses/NOTICE.
- **THREAT_MODEL.md** covers: a compromised agent key, a compromised LLM, a malicious vendor, a compromised relayer or facilitator (it can censor but not forge), replay, front-running, griefing, key storage, and upgradeability.
- **DEVLOG.md**: daily progress with tx hashes, which judges can audit.

## 10. Evidence pack for the submission
- A deployments table and 15–20 curated tx hashes: grant (UserOp), redelegated payment, blocked attempt, breaker trip, cascade revoke, approval, escrow release, escrow refund, registry ops.
- Live URLs (console, sandbox, facilitator `/supported`), video, repo commit, test counts, and soak stats.

## 11. Risk register
| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| DelegationManager incompatible with Kernel or Shanghai | Med | High | S2 on day 1; fallback `QMDelegationManager` |
| Bundler unavailable or flaky | Med | Med | Agent payments don't use the bundler; admin ops fall back to direct `handleOps` |
| ZK-counter OOC on redemption | Low-Med | High | S5 measures it; keep chains ≤ 4 deep and enforcers light |
| tUSD8 scarcity | High | Med | Micro-amounts; grant request on day 0; sandbox caps |
| LLM nondeterminism in the live demo | Med | High | Typed tools, structured outputs, scripted runner, backup recording |
| RPC limits, no WS | Med | Low | Polling with backoff; indexer; cache |
| Explorer verifier stays broken | High | Low | Publish commit and sources; retry daily |
| Scope creep | High | High | Gates plus freeze on 6 Dec; stretch items explicitly optional |
| Key leakage | Low | High | gitleaks; encrypted keystores; minimal hot balances |
| Judges know ERC-7710 prior art | Med | Med | Honest framing (§7.6); the novelty is cross-org hiring, the enforcers, `erc7710` on Aevum, and finality |

## 12. Questions for the QDay team (Discord, day 0)
1. What is the official Aevum bundler endpoint for EntryPoint v0.7? Does `bundler.qday.io` serve chain 44005, and what are its rate limits?
2. Could we get a tUSD8 grant (about 200) for an agent-economy demo with many micro-payments?
3. Are the stablecoin paymaster and the x402 facilitator live on Aevum? If so, what are the addresses or URLs? (Use theirs if live; ours becomes the reference or alternative implementation.)
4. What's the ETA for the explorer verifier? Is Sourcify an acceptable substitute?
5. Are there known ZK-counter or OOC limits we should design under?
6. Is the planned ML-DSA-65 and hybrid precompile ABI (`abi.encode(publicKey, message, signature)` → bool) stable enough to target for forward compatibility?

## 13. Sources
- Starter Guide V3 (PDF provided); DoraHacks page text (provided)
- https://github.com/qday-io/aevum-starter-kit · https://github.com/qday-io (bundler, kernel, demo-paymaster, qday-pqc-sdk repos)
- https://qday.io/ · https://qday.io/about · https://qday.io/build · https://qday.io/official-links
- https://wiki.qday.info/Knowledge/technical/developer-guide/getting-started/ (and sibling pages: erc-4337-development, ai-agent-development, payment-development, precompiled-contracts)
- https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md (plus `specs/schemes/{exact,upto,batch-settlement}`)
- https://github.com/erc-8004/erc-8004-contracts · https://eips.ethereum.org/EIPS/eip-8004
- https://github.com/d-hinders/Haven-AI/issues/3330 · https://github.com/harsh11067/vectis
- https://oecd.ai/en/incidents/2026-05-04-4a73 · https://www.giskard.ai/knowledge/how-grok-got-prompt-injected-an-x-user-drained-150-000-from-an-ai-wallet
- https://marketscale.com/industries/software-and-technology/zero-click-commerce-arrives-ai-agents-set-to-intermediate-15-trillion-in-b2b-purchases-by-2028/
- https://www.digitalcommerce360.com/2025/10/20/mckinsey-forecast-5-trillion-agentic-commerce-sales-2030/
- https://docs.ramp.com/llms-guides/agent-cards.txt · https://ramp.com/blog/agentic-payments
- Competitor repos listed in §4 (GitHub search, 16 Nov)
