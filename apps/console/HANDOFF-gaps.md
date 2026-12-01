# Gaps: vendor reputation, revoke from the drawer, setup wizard first budget (status log)

Started 2026-12-01. Order: 1 reputation → 2 revoke → 3 setup first budget. Nothing committed, pushed, deployed or broadcast to 44005.

## Status
- [x] 1. Vendor reputation (`Vendor.reputation`, vendors page, Try-it, landing): done, unit tests green
- [x] 2. Revoke from the budget drawer (`POST /api/revoke`): done, unit + fork green
- [x] 3. Setup wizard first budget (sign grant, register, fund, first payment): done, unit + fork e2e green

## Log
- Reading context (handoffs, gateway, signer, sdk).
- 1 done: api `VendorReputation` + `Vendor.reputation` (nullable, optional); sdk `payeeScore()` + `scores` ABI; gateway
  `InfoService.reputation()` (60 s cache, null on error); console `reputationOf()` prefers it; vendors page adds reviews + refresh time;
  mocks carry it. Gateway 37/37, console gaps test 2/2, tsc clean. Landing shows no vendor scores (n/a).
- 2 in progress: signer `issuer` tx preset + `disableDelegation` known; `deploy/config/signer-policies.json` sandbox `tx` entry
  (DM.disableDelegation only, value 0, gas ≤ 200k). Signer 52/52.
- 2 gateway done: api `RevokeRequest`/`RevokeResult`, `TreeNode.revokeBy|revokedTx|treasury` (additive); `src/revoke.ts`
  (`POST /api/revoke`, admin + QM_GATEWAY_LIVE; treasury → CFO-signed UserOp via `reset.ts` `sendTreasuryCall`; issuer → own
  legacy tx via /sign-tx; others 403); tree follows visitor treasuries (`registry.setupKernels()`). Gateway unit 41/41.
  **Fork (stack 41) revoke 4/4:** treasury revoke handleOps **195,416 gas**; sandbox issuer revoke **74,822 gas** (≈0.000075 tQDAY at
  1 gwei). Next: drawer UI.
- 2 console done: `RevokeButton` (typed-label confirm via `confirmMatches`, disabled with plain reason when `revokeBy` is null or no
  admin token; shows "Revoked for good" + tx from the hook or `TreeNode.revokedTx`), `useRevoke()`, `gateway().revoke()`, mock
  `/api/revoke`; `ConfirmDialog` gains `confirmDisabled`. Console 27/27, tsc clean. **Item 2 done.** Starting 3.
- 3 gateway done: sdk `buildRootGrant()` (grantRoot uses it), x402-aevum `kernelV31TypedData()` / `kernelV31Signature()`; api
  `SetupGrantDraftRequest|SetupGrantDraft|KernelTypedData|SetupGrantRequest|SetupGrantResult|SetupTreasury`; gateway
  `POST /api/setup/grant/draft`, `POST /api/setup/grant` (ERC-1271 `isValidSignature` on the visitor Kernel before registering),
  `GET /api/setup/treasury/:kernel`; only treasuries with a sequenced wizard plan. Tree follows them (`TreeNode.treasury`).
  Gateway unit 44/44. Next: console controller + UI, then fork e2e.
- 3 console done: `lib/firstBudget.ts` (framework-free: `agentKeyFor`, `signFirstBudget`, `payFirst`; key in sessionStorage
  `qm:setup:v1:<kernel>`, resumable), `useFirstBudget()` hook (sign / balance poll 5 s / send tUSD8 from wallet (legacy) / pay),
  `WizardSigner.signKernelTypedData` (eth_signTypedData_v4, switches/adds the Aevum chain first) + `sendTusd8`; a 409 "already set
  up" plan now continues with the existing treasury; setup page steps 4 Sign the first budget, 5 Fund, 6 First payment, 7 Done;
  mock routes. Console gaps test 5/5, tsc clean. Next: fork e2e (gateway fork test driving the console lib), next build.
- 3 fork e2e (stack 41) `services/gateway/test/fork/firstbudget.fork.test.ts` 4/4, fresh owner key, console code over HTTP:
  setup handleOps **335,899 gas**; first budget signed + registered ~0.4 s; Kernel `isValidSignature` = 0x1626ba7e; funded 1 tUSD8;
  first payment to MarketData from the visitor treasury **657,093 gas** (relayer-paid), 3.7 s. Next: full fork suite, builds, docs.
- Full fork suite on stack 41: **23/23** (sandbox 6, setup 5, reset 4, revoke 4, first budget 4). Added after: visitor treasuries
  labelled "Visitor treasury 0x…" in the gateway; the tree drawer hides the demo org's freeze/undo for visitor-treasury nodes
  (their owner is their guardian).
- Final checks: workspace typecheck clean (19 projects, excl. packages/aevum); gateway unit **44/44**; signer **52/52**; x402-aevum
  **47/47**; console vitest **28/28**; `next build` green (default and mock). Fork suite on stack 41 **23/23**. UI check (headless
  Chrome over CDP against a mock `next start`, fake injected wallet) at 390 and 1280 px: vendors, tree → Revoke dialog (locked until
  the label matches, then "Revoked for good"), setup wizard end to end through the first payment; no horizontal overflow, no console
  errors. Fork stack 41 down; no servers of mine running. `.next` left as a default (non-mock) build.

## Summary (final)

### Contract additions (`packages/api`, all additive)
- `Vendor.reputation?: {score 0–100, reviews, updatedAt (unix s)} | null` (`VendorReputation`).
- `TreeNode.revokeBy?: "treasury" | "issuer" | null`, `TreeNode.revokedTx?: hex32 | null`, `TreeNode.treasury?: address`.
- `POST /api/revoke` ← `RevokeRequest {delegationHash}` → `RevokeResult` (= TxResult), admin.
- `POST /api/setup/grant/draft` ← `SetupGrantDraftRequest {kernel, delegate, policy}` → `SetupGrantDraft {kernel, delegationHash,
  delegation, typedData (KernelTypedData), summary}`; `POST /api/setup/grant` ← `SetupGrantRequest {delegation, label?}` →
  `SetupGrantResult`; `GET /api/setup/treasury/:kernel` → `SetupTreasury {kernel, owner, balance, grants}`. Public, rate-limited,
  only for treasuries with a sequenced wizard plan; the grant is checked by ERC-1271 `isValidSignature` on the visitor Kernel.

### Library additions
- sdk: `payeeScore(ctx, agentId)`, `scores` in `verifiedPayeeRegistryAbi`, `buildRootGrant(ctx, g)` (unsigned; `grantRoot` uses it).
- x402-aevum: `kernelV31TypedData(hash, kernel, chainId)`, `kernelV31Signature(sig)`.
- signer: `issuer` tx preset (KernelDelegationManager.disableDelegation only, value 0, gas ≤ 200k); `disableDelegation` is a known name.

### Files
- api `packages/api/src/index.ts`; sdk `packages/sdk/src/{abi,payee,grants}.ts`; `packages/x402-aevum/src/kernel.ts`.
- gateway `src/{info,revoke (new),reset,tree,registry,setup,app,build,index}.ts`; tests `test/{helpers,app.test}.ts`,
  `test/fork/{env.ts, revoke.fork.test.ts (new), firstbudget.fork.test.ts (new)}`.
- signer `src/txpolicy.ts`, `test/txsign.test.ts`; `deploy/config/signer-policies.json`.
- console: `src/lib/{api.ts, firstBudget.ts (new)}`, `src/hooks/{console.ts, useSetupWizard.ts, useFirstBudget.ts (new), index.ts}`,
  `src/components/qm/{console.tsx (RevokeButton, confirmMatches), dialog.tsx (confirmDisabled), util.ts (reputationOf), index.ts,
  lab.css, README.md}`, pages `src/app/console/{vendors,tree,setup}/page.tsx`, `src/mocks/{gateway,fixtures}.ts`, `test/gaps.test.ts`.

### Gas (fork of Aevum, stack 41, `--hardfork shanghai`)
| action | sender | gas |
|---|---|---:|
| revoke a demo-treasury grant (treasury UserOp → DM.disableDelegation) | ops (handleOps) | 195,416 |
| revoke a sandbox session (DM.disableDelegation) | sandbox issuer | 74,822 (≈0.000075 tQDAY at 1 gwei) |
| setup wizard handleOps (deploy + executor + guardian) | ops | 335,899 |
| first payment from a visitor treasury (root → leaf, MarketData) | facilitator relayer | 657,093 |
| first budget signature + registration | none (off-chain + an eth_call) | 0 |

### What the lead must do to deploy (nothing here was deployed or broadcast)
1. Review and commit; redeploy Railway (gateway + signer read the same image) and Vercel (console).
2. Signer policy: the image's `deploy/config/signer-policies.json` now gives the `sandbox` key a revoke-only tx policy. Railway's
   env already points `QM_SIGNER_POLICIES_FILE=/app/deploy/config/signer-policies.json` (as in `deploy/fly.toml`); confirm it on the
   service. Alternative without the file: `QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops,sandbox:issuer`.
3. Fund the sandbox issuer key `0x0DB8…5d24` (vault name `sandbox`) with **0.002 tQDAY** from qm-ops (≈ 26 session revokes at
   1 gwei; a legacy transfer, your broadcast). Without it, session revokes fail with "the sandbox key has no tQDAY for gas".
4. The ops key pays treasury revokes (~195k gas each) and wizard setups (~336k): it held ~0.01 tQDAY after G4; top it up if low.
5. No new env vars. `QM_GATEWAY_LIVE=1` (already on) gates revoke; the admin token gates it in the console.
6. Smoke test on Aevum: `/console/vendors` shows "92 / 100 · From N trusted reviews"; revoke a throwaway CFO grant from the drawer
   (type its label); run the setup wizard with a fresh wallet holding QDay faucet tUSD8 through to the first payment.

### Notes / limits
- Revoking the judge sandbox's root from the drawer ends every sandbox session for good (the dialog warns); keep it for emergencies.
- Visitor-treasury budgets show in the shared tree (labelled "Visitor treasury 0x…"); the demo org's freeze/undo/revoke don't apply
  to them, and the drawer says so. The visitor's own revoke/freeze from their wallet isn't built.
- Wallets sign typed data only for their active chain, so the wizard asks the wallet to switch to (or add) QDay Aevum before the
  first-budget signature; on the local fork (440050) a browser wallet must be on that chain manually.
- The vendors list memo is 30 s and the score cache 60 s, so a refreshed score shows within ~90 s.
