# Spikes S1–S7 (day 0–1, 16 Nov 2026)

Definitions and go criteria: `PLAN.md` §8. Decisions: `docs/adr/ADR-001-delegation-layer.md`.
Solidity spikes are small Foundry projects that reuse `../../contracts/lib` and `common/AevumKernel.sol`
(Kernel v3.1 / EntryPoint / tUSD8 helpers). Run them against `bash scripts/fork.sh` (= `make fork`).

| Spike | Verdict | One-line evidence |
|---|---|---|
| [S1 Kernel UserOp via SDK](S1-kernel-userop/RESULT.md) | **GO** (real send pending) | ZeroDev SDK `useMetaFactory:false`: fork send via Alto ok (354,992 gas); QDay's Rundler at `bundler.qday.info` estimated a counterfactual Kernel deploy+call |
| [S2 Delegation Framework on Kernel](S2-delegation-kernel/RESULT.md) | **GO** | Selector match `0xd691c964`; stock DM can't install (no `onInstall`) → 25-line adapter; root→A→B moves tUSD8; disabling root reverts the branch; 12/12 tests; 55 files Shanghai-safe; MIT+Apache-2.0 |
| [S3 ERC-1271 EIP-3009](S3-erc1271-eip3009/RESULT.md) | **GO** | Kernel pays via `transferWithAuthorization(bytes)` (75k) and funds escrow via `receiveWithAuthorization(bytes)`; replay refused; 5/5 |
| [S4 ERC-8004](S4-erc8004/RESULT.md) | **GO** | Shanghai build, proxy deploy, `setAgentWallet` with EOA and Kernel proofs, wallet cleared on transfer; `getSummary` is O(n) → snapshot in the enforcer |
| [S5 Aevum counters](S5-aevum-counters/RESULT.md) | **PENDING** your run | Script dry-ran 17/17 on the fork node (3-link redemption 404,543 gas; blocked redemption reverts); Aevum's node runs the probes via `eth_call` overrides |
| [S6 Indexer](S6-indexer/RESULT.md) | **GO (poller)** · Ponder NO-GO | Poller head lag p95 3.4 s, backfill 2,700 blocks/s; Ponder still 17 s behind after 150 s |
| [S7 Agent runtime](S7-agent-runtime/RESULT.md) | **PENDING** your API key | Tool Runner + strict tools + quarantined structured-output extractor + `fallbacks: "default"`; typechecks |
