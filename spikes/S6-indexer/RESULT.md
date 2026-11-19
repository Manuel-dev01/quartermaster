# S6: indexing tUSD8 Transfer on Aevum

**Decision: GO with the chunked poller** (kit `getLogsChunked` + SQLite). **Ponder: NO-GO for now** (didn't reach
< 5 s lag inside the time box; heavier to run). Measured from this dev machine, whose RPC round trip to
`rpc-test.qday.info` is **≈ 1.0 s**; a host near the RPC will do better on both.

## What was tried (read-only against the real chain)
| | Chunked poller (`src/poller.ts`) | Ponder 0.18.8 (`ponder/`) |
|---|---|---|
| Setup | kit `getLogsChunked` (≤ 1,000 blocks/request), `node:sqlite`, HTTPS polling every 500 ms, cursor table, idempotent inserts keyed by (tx, logIndex) | `chains.aevum` with `pollingInterval: 1000`, `ethGetLogsBlockRange: 1000`, PGlite; tUSD8 `Transfer` handler + a per-block handler logging head lag |
| Backfill | **5,000 blocks in 1.9 s ≈ 2,700 blocks/s** (5 requests), 2 transfers found | from block 3,344,000; included in a ~60 s start-up (15 s DB connect, migrations, sync) |
| Head lag (now − block.timestamp when indexed) | **p50 2.78 s · p95 3.38 s · max 3.38 s** over 60 s → **PASS (< 5 s)** | 128 blocks over ~150 s: started at 63 s, falling ~0.6 s per block, **17 s at the end** (p50 25.7 s) → **not converged = FAIL in the time box** |
| Moving parts | 1 process, 1 file | dev server, PGlite/Postgres, codegen, API file required |

Chain cadence check: 1,000 blocks span 1,013 s (≈ 1 s blocks, mostly empty). Block timestamps have 1 s resolution, so
lag numbers carry ±1 s.

## Decision
- Phase 2 indexer = this poller, extended to the DelegationManager (`RedeemedDelegation`, `DisabledDelegation`),
  our enforcers' events, EntryPoint `UserOperationEvent`, and tUSD8 `Transfer`/`AuthorizationUsed`.
  Add a confirmation depth (reorgs are possible before a batch is virtual) and reconcile against
  `zkevm_batchNumberByBlockNumber` for the finality stage.
- Revisit Ponder only if we need its GraphQL layer, and then run it on a host close to the RPC.

Run: `pnpm --filter @quartermaster/spike-s6-indexer poller 60` · `pnpm --filter @quartermaster/spike-s6-indexer ponder`
