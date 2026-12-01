# Console screens: overview, budget tree, approvals, receipts, alerts (handoff)

**Status: done.** Nothing committed, pushed, deployed or broadcast to Aevum 44005. No new npm dependencies. Fork stack 31 is
down; no servers of mine are running.

## Checks
- Console: `tsc --noEmit` clean, vitest 23/23 (new: `test/console-screens.test.ts`, 5), `next build` green (mock and default env).
- Gateway: typecheck clean, unit tests **36/36** (the original 28, plus 5 in `test/stats.test.ts` and 3 in `app.test.ts`).
  Fork tests **15/15** on stack 31: sandbox 6, setup 5, and the new `test/fork/reset.fork.test.ts` 4. Each reset handleOps
  took about 110k gas on the fork (resetDelegation 110,363, releaseAgent 110,274, resetRealm 109,103).
- Screenshots: `dev/screenshots/screens/console-*.png`, taken by `node dev/screens-console.mjs <base>`.
  - They cover 1280 and 390 px, dark theme, plus light theme for 4 screens.
  - Interactions: budget selected, receipt drawer, kill dialog, reject dialog.
  - Preview states via `?state=loading|empty|error|stale`.
  - Result: no horizontal overflow and no console errors.

## Backend additions (additive; `packages/api` + `services/gateway`)
| route / field | what |
|---|---|
| `GET /api/stats?tzOffset=<min>` → `Stats` | Spent today (the viewer's local day) and over a rolling 7 days, by agent. Also failed payments, the pending-approval count and the oldest pending one. Computed from the receipts (`src/stats.ts`). |
| `GET /api/receipts/:id/lineage` → `Lineage` | Each hop of the authority chain, leaf first. Each hop has kind, labels, caveats and the delegation's signature from the registry (`src/purposes.ts`). |
| `POST /api/kill/reset` ← `ResetRequest` → `TxResult` (admin) | `resetDelegation` / `releaseAgent` / `resetRealm`. Each is one treasury UserOp: the CFO key (Kernel owner) signs it through the signer's sign-hash, and the ops key relays `handleOps` through /sign-tx, as in the setup wizard (`src/reset.ts`). It is gated by `assertCanBroadcast` (QM_GATEWAY_LIVE) and simulates first. A failed broadcast reports `submitted` with the hash and is never retried. |
| `Receipt.purposeText?` | The purpose in plain words. It comes from a judge sandbox session in the chain, a CFO one-time grant (the agent's stated purpose) or a recent showcase/red-team run's step for that tx. Otherwise null. |
| `TreeNode.breaker?` | `{code 1–4, link, agent}`: which stop blocks the node, so the console can offer the matching undo. |
Small helpers were added too: `RunManager.noteForTx`, `ApprovalsService.purposesByGrant`, and `ReceiptsService.all/get` plus a purposes hook.

**Railway redeploy needed** for these to work live. Until then the console degrades gracefully:
- The stat tiles say "Couldn't load spending".
- Lineage shows hashes with an error and a retry.
- Undo shows the gateway's 404.
- **"Stops in effect" shows nothing**, because `breaker` is absent.

On Aevum, an undo is a real broadcast by whoever clicks it. It needs the ops key funded with gas (≈110k gas each) and the
cfo key in the signer vault.

## Console files
- Pages: `src/app/console/{page,tree/page,approvals/page,receipts/page,alerts/page}.tsx`.
- Shared components (new file): `src/components/qm/console.tsx` + `console.css`. These are TreeTiers, Drawer, BudgetDrawer,
  ReceiptDrawer, LineageList, KillCard, UndoStopButton, PendingApprovalRow, CONSOLE_EMPTY/ERROR, tiersOf and topFrozen. They
  are exported from `index.ts`.
- `ApprovalCard` gets an optional `askReason` (the reject dialog asks for a reason) and `onReject(id, reason?)`. The default is unchanged.
- Hooks (new): `src/hooks/console.ts` has useStats, useLineage, useReset + sameReset, and useScreenPreview (`?state=`).
  `useApprovals().reject(id, reason?)`.
- `lib/api.ts`: `stats()`, `lineage()`, `resetKill()`, `reject(id, reason?)`. The mock (`mocks/gateway.ts`) serves all of
  them, plus breaker info and purposes.

## Remaining gaps
- **Revoke** in the budget drawer is disabled, with a note. Revoking must be signed by the delegator, and the gateway holds
  no agent keys. Revoking the treasury's own root grants would be possible with the reset path, but it is permanent, so it
  was left out on purpose.
- **"Checked on chain"** in the lineage is inferred from the receipt being sequenced, since redemption verified every
  signature. The gateway does not re-verify the signatures.
- **Finality ladder times:** only the sequenced time (the block time) is known per receipt. The other stages show typical times.
- **Ledger filters** apply to the loaded pages. Search runs on the client.
- **Stats** come from the gateway's receipts cache (3 s).
- **Admin token:** kill, undo and approve still need it, set on /console/redteam. The screens link there when it's missing.
- **Shell (not mine):** in full-page screenshots the sticky sidebar ends at the viewport height.

## Screenshots without clobbering another agent's `.next`
I built into a temporary dist dir through an opt-in `distDir` env in next.config. I have reverted that, along with the
tsconfig includes Next added and the .gitignore line. To repeat it: `NEXT_PUBLIC_QM_MOCK=1 next build && next start -p <port>`,
then `node dev/screens-console.mjs http://127.0.0.1:<port>`.
