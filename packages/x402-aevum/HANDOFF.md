# x402-aevum / facilitator: handoff (2026-11-20, workstream complete)

**State:** all seven steps of the lead's plan are done. Both typechecks are clean, and 74 tests pass: 62 in the package (45 unit, 17 fork) and 12 in the service (6 keystore unit, 6 fork end-to-end).
The fork on 8562 has been stopped (as the original brief asks). To re-run the fork tests, start it again: `anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8562 --silent`. No commits, no Aevum (44005) broadcasts, no installs.

## Files
`packages/x402-aevum/`:
- **Source** (`src/`): `constants`, `caip2`, `schemas`, `headers`, `errors`, `abi`, `kernel`, `delegation`, `eip3009`, `retry`, `rateLimit`, `ledger`, `nonceQueue`, `finality`, `revert`, `keys`, `facilitator`, `client`, `fetch`, `middleware`, `index`.
- **Unit tests** (`test/unit/`): `headers`, `signing`, `ledger`, `nonceQueue`, `retry`.
- **Fork tests** (`test/fork/`): `helpers.ts`, `tree.ts`, `eip3009.fork.test.ts`, `erc7710.fork.test.ts`, `reconcile.fork.test.ts`.
- `vitest.config.ts`, `README.md` (API, behaviour, wire decisions, service env and routes), and `package.json` (adds the `test` / `test:fork` scripts only).

`services/facilitator/`:
- **Source** (`src/`): `keystore.ts` (V3 decrypt/encrypt), `signer.ts` (sealed RelayerSigner), `config.ts` (env, deployments, wiring), `app.ts` (routes), `main.ts` (server + reconcile loop), `index.ts`.
- **Tests** (`test/`): `keystore.test.ts`, `e2e.fork.test.ts`.
- `vitest.config.ts`, `.gitignore` (`data/`, `*.sqlite`), and `package.json` (adds the `start` / `test` scripts only).

## Measured on the fork (anvil proxies Aevum state, so expect about 1 s per RPC round trip on the real chain)
| | verify | settle (including receipt) |
|---|---:|---:|
| eip3009 EOA / Kernel | ~1.0 s | ~0.3 s |
| erc7710 3-link (warm) | ~1.4 s (~10 s on a cold fork's first touch) | ~0.6 s |

The 3-link redemption uses **632,875 gas** (G1 on Aevum: 631,922).

## Decisions applied
- **Pending (lead's decision):** the merchant answers 402 with `PAYMENT-RESPONSE {status:"pending", txHash, settlementId}`. The client polls `/settlements/:id` and retries with the same header. The ledger returns the stored result and never sends a second tx. This is tested both at the core and end to end.
- Everything else is in README.md under "Wire choices":
  - DelegationManager allowlist.
  - Empty chains rejected.
  - The facilitator builds the execution itself.
  - Gas caps.
  - Our error codes.
  - `extra.delegate` / `extra.delegationManager` in the requirements.

## Open questions
1. **Where to advertise the erc7710 redeemer.** The spec has no place for it. We use `accepts[].extra.{delegationManager,delegate}`; this is worth raising upstream.
2. **Trusted DelegationManager list.** The spec says none is needed, but that is unsafe for a facilitator that pays gas. We keep an allowlist.
3. **erc7710 error codes.** The spec defines none; ours are documented in the README.
4. **`maxTimeoutSeconds` and the eip3009 `validBefore`.** We don't enforce an upper bound; the spec is silent.
5. **The `verified` finality stage.** It's read lazily via `zkevm_*` on `GET /settlements/:id`. The receipts service should own polling it.

## For the lead
- **Real relayer:** set `QM_RELAYER_KEYSTORE=.secrets/keystores/qm-relayer` and `QM_RELAYER_PASSWORD_FILE=<password file>`, then `pnpm --filter @quartermaster/facilitator start`. Fund the relayer with tQDAY; `/health` shows its balance.
- **Public deploy:** set `QM_HOST=0.0.0.0` and put a persistent volume behind `QM_FACILITATOR_DB`.
- **NOTICE.md:** no new dependencies were added. hono, viem, zod and @hono/node-server were already declared.
- **Logs:** `node:sqlite` prints an ExperimentalWarning on Node 22–24. It's harmless; `NODE_NO_WARNINGS=1` silences it.

## Possible follow-ups (not done)
- `DeliveryStore` backed by SQLite for merchants. The current one is in memory, so a merchant restart forgets pending payments (the facilitator still blocks replays).
- KMS signer adapter.
- `/settlements` list endpoint for the console.
