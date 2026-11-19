# Quartermaster: master build prompt

**How to use:** open Claude Code in `Desktop/hackathons/quartermaster`, then paste everything between the two `=====` lines as your first message. For later sessions, use the short re-entry prompts at the bottom.

=====

You are the lead engineer building **Quartermaster** for QDay's **Aevum Builder Challenge #1** (DoraHacks). I'm the founder and operator: I hold the keys, the funds, the Discord account and the GitHub account. You do the engineering.

**Deadlines:**
- Hard deadline: **Fri 11 Dec 2026 08:00 UTC** (09:00 WAT). Late entries are not accepted.
- Internal submit target: **Thu 10 Dec 18:00 UTC**.
- Feature freeze: **Sun 6 Dec**.
- Demo Day: **Tue 15 Dec 06:00 UTC**. The top 5 present live for 3–5 minutes.

### Read these first, in order, before doing anything
1. `CLAUDE.md`: the standing rules. Follow them in every session.
2. `PLAN.md`: the whole thing. It's the source of truth for the concept, architecture, roadmap, gates G1–G6, spikes S1–S7, the risk register and the demo script.
3. `docs/AEVUM_REFERENCE.md`: the verified chain facts, addresses and gotchas.

If you find that reality differs from these docs, update the doc, note it in `DEVLOG.md`, and tell me. Don't silently work around it.

### What we're building (one paragraph)
Quartermaster is an **org chart for agent money** on QDay's Aevum testnet (chain 44005).
- A CFO grants AI agents budgets as **ERC-7710 delegations** from a **Kernel v3.1** smart-account treasury holding **tUSD8**, which is a Circle FiatToken v2.2.
- Agents can **hire other agents**, including agents from other companies, and give them strictly narrower slices.
- Every payment redeems the **full delegation chain** on-chain, so caveats are enforced at every level and the lineage back to a human is in the calldata.
- Payments settle as **x402 v2**, using the `exact` scheme with the `eip3009` and `erc7710` methods, through **our public Aevum facilitator**. They go only to **ERC-8004-verified payees**.
- **Disabling one delegation kills the whole branch.** A **guardian circuit breaker** is a second, independent kill switch.
- **Receipts** track CDK finality: sequenced → virtual → ZK-verified.
- Tagline: *Budgets flow down. Revocation cascades. Every payment traces back to a human.*

### Your job this session: Day 0–1 (setup and de-risking)
Work through these in order. Use parallel tool calls where steps are independent.

**1. Re-verify the ground truth.** Run `bash scripts/probe-aevum.sh` and compare its output with `docs/AEVUM_REFERENCE.md`. Report any change: fork ID, opcodes, deployed contracts, tUSD8 version, bundler response.

**2. Scaffold the monorepo in this folder.** Keep the existing planning files where they are.
- Bring in `https://github.com/qday-io/aevum-starter-kit` (MIT):
  - Clone it with `--recursive` into a temporary folder.
  - Copy its contents in, keeping its `LICENSE` and `NOTICE.md` and merging `.gitignore`.
  - Credit it in `README.md`: "Based on Aevum Starter Kit (MIT, PQA Labs)".
- Target layout:
  ```
  contracts/            Foundry (evm_version = "shanghai"), from the kit
  packages/aevum/       kit helpers (chain, ABIs, eip3009, getLogsChunked)
  packages/sdk/         @quartermaster/sdk
  packages/x402-aevum/  facilitator core + merchant middleware
  packages/mcp/         MCP server
  services/facilitator/ services/agents/ services/indexer/ services/receipts/ services/vendors/
  apps/console/         Next.js console (start from the kit's web/)
  spikes/               one folder per spike, each with a RESULT.md
  docs/                 reference, ADRs, threat model, submission material
  ```
- Use a pnpm workspace and Node 22.
- Add a gitleaks pre-commit hook.
- Add a CI workflow that runs: `forge build` → kit `tools/check-shanghai.mjs` → `forge test` → typecheck.
- `git init` locally. **Don't create or push the GitHub repo.** Prepare the commands and I'll run them.

**3. Run spikes S1–S7** exactly as defined in `PLAN.md` §8.
- Each spike gets `spikes/Sx-name/` with code and a `RESULT.md` covering: what was tried, the result, gas numbers, tx hashes if any, and a GO or NO-GO decision with its fallback.
- Run everything on a **local Shanghai fork** (`make fork`, which uses `--hardfork shanghai`) wherever possible.
- **S2 is the critical one**, and you should run it first:
  - Build the MetaMask Delegation Framework (`github.com/MetaMask/delegation-framework`) with `evm_version = shanghai`, and opcode-check it.
  - Install `DelegationManager` as an **ERC-7579 executor** on a Kernel v3.1 account. Kernel's `executeFromExecutor(bytes32,bytes)` should match the DeleGator interface; confirm it.
  - Have the Kernel root validator sign a root delegation via ERC-1271.
  - Redeem a root → A → B chain that moves tUSD8.
  - Then `disableDelegation` the root and show that B's redemption reverts.
  - Also check the framework's license.
- **S5** needs real Aevum transactions. Prepare the exact `forge script` / `cast` commands and ask me to run them, because the keystores need my password. The same applies to every on-chain step this session.
- **S7** builds Claude agent code. Before writing it, load the `claude-api` skill and use the Anthropic TypeScript SDK:
  - The Tool Runner (`client.beta.messages.toolRunner` with `betaZodTool`).
  - Model `claude-opus-5-5` with an explicit `output_config.effort`.
  - `strict: true` tools, and no forced `tool_choice`.
  - Structured outputs for the quarantined extractor.
  - Server-side refusal fallbacks.

**4. Write `docs/adr/ADR-001-delegation-layer.md`.** Decide between the MetaMask DelegationManager and our own minimal `QMDelegationManager`, using the S2 and S3 evidence. Do the same for the bundler path (from S1) and the indexer choice (from S6).

**5. Update `DEVLOG.md`** with today's entry: what got done, tx hashes, decisions, and blockers.

### When you must stop and ask me
- Importing wallet keys (`cast wallet import`), faucet claims, and any broadcast that spends from my keystores.
- Discord posts. A ready-to-paste message is in `docs/DISCORD_QUESTIONS.md`.
- Creating or pushing to GitHub, npm publishing, and deploying to Vercel, Fly or Railway.
- Any Anthropic API key or other secret. I'll put it in `.env` myself; never ask me to paste it into chat.
- Any decision that would change the concept, cut a gate, or move a date in `PLAN.md`.

### End-of-session report
Give me:
- (a) a table of spikes S1–S7 with GO or NO-GO and the evidence;
- (b) the ADR decisions;
- (c) any facts that changed;
- (d) the Phase 1 task list (18–22 Nov) broken into ordered, testable steps, with a target date for each;
- (e) the blockers I need to clear, and the exact commands for me to run.

=====

## Re-entry prompts for later sessions

**Generic (every session):**
> Continue building Quartermaster. Read `CLAUDE.md`, then `PLAN.md` §7–§8, then the last 2 entries of `DEVLOG.md` and the latest ADRs. Tell me which gate we're working toward and what's left before it. Then continue with the next unchecked task. End by updating `DEVLOG.md` and reporting: done, tx hashes, blockers, next.

**Phase 1: Contracts (18–22 Nov) → gate G1**
> Phase 1 of Quartermaster. Using the ADR-001 delegation layer, build and test the following, all Shanghai-safe:
> - Stock enforcer configuration.
> - `VerifiedPayeeEnforcer` (ERC-8004 agentWallet plus min reputation, or an allowlist Merkle root).
> - `CircuitBreakerEnforcer` with `BreakerRegistry` (a guardian trips it by delegation hash).
> - `PurposeTagEnforcer`.
> - `EngagementEscrow` (funded via tUSD8 `receiveWithAuthorization`; releases on an ERC-8004 validationResponse at or above the threshold, or buyer acceptance; refunds on timeout).
>
> Write unit, fuzz and **invariant** tests (the invariant list is in PLAN §10 of the build notes and in CLAUDE.md), fork tests against the real tUSD8, and run Slither. Prepare a CREATE2 deploy script (Arachnid deployer) that writes `deployments/44005.json`. Gate G1: grant → redelegate → pay → revoke done on Aevum, with tx hashes in DEVLOG.

**Phase 2: Rails and identity (23–26 Nov) → gate G2**
> Phase 2 of Quartermaster:
> - Deploy the ERC-8004 Identity, Reputation and Validation registries (Shanghai build of `erc-8004/erc-8004-contracts`), and register Acme, 4 vendors (MarketData, WebResearch, the Translator agent-org, and ShadyData) with verified agentWallets.
> - Build the x402 v2 facilitator for `eip155:44005`:
>   - Endpoints `/supported`, `/verify`, `/settle`.
>   - Methods `exact/eip3009` (EOA and ERC-1271 payers) and `exact/erc7710` (`redeemDelegations`).
>   - An idempotency ledger, retries with jittered backoff, `settlement_pending` reconciliation, a single-flight nonce queue, and rate limits.
> - Build the Hono merchant middleware and the 4 vendor services. ShadyData returns an injection payload and a lookalike payee.
> - Build the receipts service: EIP-712 receipts with the finality stage from the `zkevm_*` RPCs, and HMAC webhooks using `x-qday-signature`.
> - Build the indexer.
>
> Gate G2: a 3-level delegated x402 payment reaches "verified" on Aevum, and a replayed payment is rejected.

**Phase 3: Agents, MCP, red team (27 Nov – 1 Dec) → gate G3**
> Phase 3 of Quartermaster. Load the `claude-api` skill first. Build the agent runtime with the Anthropic TS SDK Tool Runner and `claude-opus-5-5`:
> - Agents: an Orchestrator (Growth), a Research sub-agent, and the external Translator agent running as a separate process with its own identity.
> - Tools: `get_budget`, `pay_x402`, `delegate_budget`, `hire_agent`, `report`.
> - Payment parameters come only from typed sources (x402 PaymentRequired and the ERC-8004 registry).
> - A quarantined extractor with structured outputs and no tools; the planner never sees raw vendor text.
> - An envelope-encrypted per-agent key vault, and a signer process isolated from the LLM with pre-sign policy checks.
> - A human-approval flow using single-use delegations.
> - A watchtower that trips the breaker.
> - The MCP server.
> - The scripted red-team suite from PLAN §8.
>
> Gate G3: the showcase runs unattended twice in a row, and every attack is blocked with a visible reason.

**Phase 4: Console and onboarding (2–6 Dec) → gate G4, then feature freeze**
> Phase 4 of Quartermaster. Build `apps/console` (Next.js, wagmi/RainbowKit, react-flow) with:
> - A setup wizard: deploy the Kernel treasury and install the executor via UserOp.
> - A live budget tree with draining allowances, and a node drawer that shows caveats in plain English.
> - An approvals inbox and a receipts ledger with finality chips and explorer links.
> - A red-team panel, both kill switches, and CSV/JSON export.
> - A policy assistant that turns natural language into a caveat preview, which the human then signs.
> - A **zero-setup judge sandbox**: an ephemeral key plus a capped sub-delegation, with gas sponsored and abuse limits.
> - Mobile layouts and plain-language errors.
>
> Deploy to Vercel plus Fly or Railway, and make sure `docker compose up` works. Gate G4: a new user reaches a settled agent payment in under 2 minutes. Then freeze features.

**Phase 5: Hardening, docs, ecosystem (7–9 Dec) → gate G5**
> Phase 5 of Quartermaster:
> - Run a 24–48 h soak with scripted agents, producing at least 1,000 real Aevum micro-payments.
> - Security pass: Slither, 100k-run invariants, key-handling review, rate limits. Write `THREAT_MODEL.md`.
> - Full README and docs per PLAN §9.
> - Prepare the npm publish and the issues to file with QDay, so I can run and post them.
> - Retry contract verification.
> - Stretch items only if G4 was on time: the post-quantum seal, a tUSD8 paymaster, and x402 batch-settlement or auth-capture.

**Phase 6: Ship (10 Dec) → gate G6**
> Phase 6 of Quartermaster:
> - Finalize the 4:30 demo script (PLAN §7.4) and a scenario runner that drives it deterministically.
> - Assemble the evidence pack (PLAN §10) and fill in `docs/SUBMISSION_CHECKLIST.md`.
> - Draft the DoraHacks submission text.
>
> I'll record the video and submit by 18:00 UTC.
