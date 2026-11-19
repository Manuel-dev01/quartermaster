# DEVLOG

Newest entry first. For each entry: done, tx hashes (with explorer links), decisions, blockers, next.

## 2026-11-16 (evening): Day 0–1 session: scaffold, spikes S1–S7, ADR-001
- **Ground truth re-verified** (`scripts/probe-aevum.sh`): chain `0xabe5`, client `cdk-erigon/2.0-qday-v2.61.19-validium`, fork id 12, PUSH0 ok, TSTORE/MCOPY invalid, same deployed/missing contracts, tUSD8 `name tUSD8 / version "2" / 6 decimals / supply 3,227,400 / not paused`. Batches 519,216 latest vs 518,689 verified (lag 527). Explorer: 162,083 total txs, 23 today.
- **Facts that changed** (docs updated: `docs/AEVUM_REFERENCE.md`, `PLAN.md` §1, `docs/DISCORD_QUESTIONS.md`, probe script):
  - `bundler.qday.io` is **NXDOMAIN**; **`https://bundler.qday.info` is QDay's Rundler for 44005** (EntryPoint v0.7, min priority fee 999,999,993 wei).
  - `eth_call` supports state overrides; `eth_estimateGas` doesn't. `eth_estimateGas` under-sizes `handleOps` → `AA95 out of gas`.
  - The kit's `check-shanghai.mjs` has two false-positive modes on third-party bytecode (fixed in our copy).
  - The stock MetaMask DelegationManager can't be installed as a Kernel v3.1 executor (no `onInstall`).
- **Scaffold:** pnpm workspace (pnpm 11, Node ≥ 22, `.nvmrc` 22) with the kit's contracts/, packages/aevum, apps/console (kit web/), examples/; skeleton packages sdk, x402-aevum, mcp and services facilitator/agents/indexer/receipts/vendors; submodules forge-std, OZ 5.1, MetaMask delegation-framework `b4b8c41`, erc-8004-contracts `b9e466c`; gitleaks pre-commit hook (`.githooks`, wired by `pnpm install`) + `.gitleaks.toml`; CI (gitleaks → forge build → Shanghai check → forge test → spikes → typecheck → console build); `scripts/fork.sh` / `fork-deal.sh` (no GNU make on this machine); README credit "Based on Aevum Starter Kit (MIT, PQA Labs)"; NOTICE.md lists every dependency + license. `git init` done locally, **nothing committed or pushed**.
- **Checks run:** `pnpm typecheck` green across 17 workspace projects; `contracts/` forge build + Shanghai check + 11 unit tests + kit fork tests (3/3 vs the Aevum RPC) green.
- **Spikes** (details in `spikes/*/RESULT.md`, all fork runs on `anvil --hardfork shanghai`, chain 440050, forked at block 3,345,398):
  - S1 **GO**: ZeroDev SDK `useMetaFactory:false`, full deploy+transfer UserOp via local Alto (354,992 gas); real `bundler.qday.info` estimate ok. Real send pending.
  - S2 **GO**: 25-line `KernelDelegationManager` adapter; root→A→B moves tUSD8; disable root kills the branch; 12/12; 2-link redeem 269k, 3-link 368k gas; framework MIT+Apache-2.0, 55 files Shanghai-safe.
  - S3 **GO**: Kernel ERC-1271 works with tUSD8 `transferWithAuthorization(bytes)` (75k) and `receiveWithAuthorization(bytes)`; replay refused. 5/5.
  - S4 **GO**: ERC-8004 registries build for Shanghai, deploy via UUPS bootstrap (use `HardhatMinimalUUPS`, not `MinimalUUPS`, and not via CREATE2 factory), EOA + Kernel wallet proofs. 6/6. `getSummary` is O(n).
  - S5 **PENDING (user run)**: script dry-ran 17/17 on the fork node (3-link redemption 404,543 gas; blocked redemption reverts `CannotUseADisabledDelegation`); Aevum node executes the probes via `eth_call` overrides.
  - S6 **GO (poller)**: head lag p95 3.4 s, backfill 2,700 blocks/s. Ponder NO-GO for now (17 s behind after 150 s).
  - S7 **PENDING (API key)**: Tool Runner + strict tools + quarantined extractor + `fallbacks:"default"`; typechecks.
- **Tx hashes:** none on Aevum yet (every broadcast this session was on the local fork; the Aevum ones need the keystores).
- **Decisions (ADR-001):** delegation layer = MetaMask Delegation Framework (Shanghai) via `KernelDelegationManager`; admin UserOps through `bundler.qday.info`, fallback EOA `handleOps` (explicit gas), Alto for dev; indexer = own chunked poller + SQLite.
- **Blockers:** gitleaks not installed (commits are blocked until it is); keystores + faucet funds; Discord post (tUSD8 grant); `.env` with `ANTHROPIC_API_KEY`; S5 + S1 real runs; GitHub repo creation/push. Slither not installed (needed in Phase 1).
- **Note:** the framework's `utils/Types.sol` imports eth-infinitism's GPL-3.0 `PackedUserOperation` struct (type only); recorded in NOTICE.md.
- **Next:** Phase 1 (18–22 Nov) → G1, task list in the session report; after the user's runs, fill S5/S7 results and S1's real UserOp hash here.

## 2026-11-16: Day 0 (research and planning)
- **Done:** researched the rubric, competitors and the platform, then picked the champion: Quartermaster (see `PLAN.md`). Probed the live Aevum chain; findings are in `docs/AEVUM_REFERENCE.md`. Wrote the plan, master prompt, standing rules (`CLAUDE.md`), Discord questions and submission checklist.
- **Key findings:**
  - Polygon CDK validium, fork 12, Shanghai EVM (no TSTORE/MCOPY), no P-256 precompile, no WebSocket, `eth_getLogs` capped at 1,000 blocks.
  - EntryPoint v0.7 and Kernel v3.1 are deployed.
  - tUSD8 is FiatToken v2.2 with ERC-1271 EIP-3009.
  - The explorer verifier is broken.
- **Decisions:** champion is Quartermaster. Delegation layer is still to be decided by spike S2 (ADR-001).
- **Blockers:** wallets, faucet funds, Discord questions, an Anthropic API key in `.env`.
- **Next:** run `MASTER_PROMPT.md` (scaffold the repo, spikes S1–S7, ADR-001).
