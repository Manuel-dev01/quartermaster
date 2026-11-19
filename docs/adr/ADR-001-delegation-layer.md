# ADR-001: Delegation layer, bundler path, indexer

- **Status:** Accepted (2026-11-16). §2 is confirmed on the fork and by a real-bundler estimate; one real UserOp on Aevum is still to run (S1).
- **Evidence:** `spikes/S1-kernel-userop`, `S2-delegation-kernel`, `S3-erc1271-eip3009`, `S5-aevum-counters`, `S6-indexer` (each has a `RESULT.md`).

## 1. Delegation layer

### Options
| | A. MetaMask DelegationManager (Shanghai build) | B. Our own minimal `QMDelegationManager` |
|---|---|---|
| Kernel v3.1 executor | Stock contract **can't be installed** (no `onInstall`/`isModuleType`). A subclass adding 4 no-op module functions installs and works (S2) | Would be written to fit |
| ERC-7710 / x402 `erc7710` | The reference implementation x402's `erc7710` method targets (`redeemDelegations`) | Same ABI, re-implemented |
| Caveats | 37 audited stock enforcers (target, method, value, ERC-20 lifetime/period/streaming caps, timestamp, limited calls, redeemer, …) | We'd write each one |
| Audits | Multiple (`audits/` in the repo) | None, written in a hackathon |
| Shanghai | 90 blobs / 55 files clean when built with `evm_version = shanghai` | n/a |
| Gas (S2/S5) | 3-link chain with 8 caveats: 368k (forge) / 404.5k (full tx on the fork node) | Possibly ~20–30 % less |
| License | MIT and Apache-2.0 | MIT |
| Effort | ~25 lines + config | ~400 LOC + tests + the enforcers |

### Decision
**A.** Use the MetaMask Delegation Framework @ `b4b8c41` built for Shanghai, deployed through
`KernelDelegationManager` (stock `DelegationManager` plus no-op ERC-7579 module hooks). Stock enforcers for
everything they cover; our novel enforcers (`VerifiedPayeeEnforcer`, `CircuitBreakerEnforcer` + `BreakerRegistry`,
`PurposeTagEnforcer`) implement `CaveatEnforcer` from the same framework.

### Consequences
- Delegations are standard ERC-7710 structs, so the x402 `exact/erc7710` method, the MetaMask SDK and other tooling
  work against our deployment. Our CREATE2 addresses won't match MetaMask's canonical ones (different bytecode); we
  publish ours in `deployments/44005.json`.
- The manager's owner can `pause()` every redemption. It's ours (a Kernel/guardian owner, not an EOA, by G1), and the
  README lists it as a trust assumption and as a third kill switch.
- Kernel's ERC-1271 wrapping (domain `Kernel`/`0.3.1`) is part of how the treasury signs roots; the SDK encapsulates it.
- `VerifiedPayeeEnforcer` must not call ERC-8004 `getSummary` per redemption (O(feedback), S4). It checks
  `getAgentWallet == payee` on-chain plus a reputation snapshot / Merkle proof maintained off-chain.
- Fallback B stays documented but is not built.
- Filed upstream (to do): MetaMask issue "DelegationManager can't be installed as an ERC-7579 executor"; starter-kit
  issue + PR for the `check-shanghai.mjs` false positives.

## 2. Bundler path

### Facts (S1, 2026-11-16)
`bundler.qday.io` is NXDOMAIN; **`https://bundler.qday.info` is QDay's Rundler for chain 44005**, EntryPoint v0.7. It
estimated a counterfactual Kernel v3.1 deployment + call correctly. The ZeroDev SDK works with
`useMetaFactory: false` and a custom fee function (QDay's Rundler has no `zd_`/`pimlico_` gas-price method; Aevum is a
legacy-tx chain, so pay one flat price ≥ `eth_gasPrice` and ≥ `rundler_maxPriorityFeePerGas`).

### Decision
1. **Primary for treasury admin ops** (deploy, install executor, grant/revoke, approve): UserOps through
   `https://bundler.qday.info` via the ZeroDev SDK (`useMetaFactory: false`).
2. **Fallback, already proven (S2, S5):** our relayer EOA calls `EntryPoint.handleOps` directly with an explicit gas
   limit ≥ the op's declared limits (otherwise `AA95 out of gas`). Switch automatically when the bundler errors or
   doesn't include the op within N blocks.
3. **Dev/CI:** Alto against `make fork` (`scripts/run-alto-fork.sh`). Alto is GPL-3.0; it's a tool we run, never a
   dependency we ship.
4. **Agent payments don't use a bundler at all:** the facilitator calls `redeemDelegations` (erc7710) or
   `transferWithAuthorization` (eip3009) from its own EOA.

## 3. Indexer

### Decision
**Our own poller** on the kit's `getLogsChunked` (≤ 1,000 blocks/request) + SQLite (`node:sqlite`), HTTPS polling.
S6 measured head lag p50 2.8 s / p95 3.4 s from a machine with a 1.0 s RPC round trip, and backfill at ~2,700
blocks/s. Ponder 0.18 configured for Aevum (`ethGetLogsBlockRange: 1000`, polling) was still 17 s behind after ~150 s
of catching up, and needs PGlite/Postgres plus an API server. We revisit Ponder only if we need its GraphQL layer.

### Consequences
- `services/indexer` owns: cursor persistence, idempotent inserts keyed by (tx, logIndex), a confirmation depth, and
  finality stage via `zkevm_batchNumberByBlockNumber` / `zkevm_virtualBatchNumber` / `zkevm_verifiedBatchNumber`.
- Deploy it close to the RPC to keep lag low for the demo.
