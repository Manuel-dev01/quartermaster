# qm: the console design system

Ported from the Claude Design exports in `designs/*.dc.html` ("Lookout"). Import everything from `@/components/qm`.
Every component takes props only. Data comes from `@/hooks`; money and stage text come from `@/lib/format`. The live gallery is
at **`/design`** (`src/app/design/gallery.tsx`), which shows every component in every state with mock data.

## Theme and tokens
- `app/globals.css` holds the design tokens (`--color-bg`, `--color-surface`, `--color-text`, `--color-accent`, `--color-divider`,
  `--color-neutral-100…900`, `--color-accent-100…800`, `--qm-amber`, `--qm-on-amber`) for `[data-theme="dark"]` (the default) and
  `[data-theme="light"]`, plus the base classes. `qm.css` holds the component classes.
- Additions to the design's tokens:
  - `--qm-on-accent` is text on a filled red. In dark it's dark text, because white on #ff5a4a is only 3:1.
  - `--qm-focus` is the focus ring. It's #ffb000 in dark and #8a5a00 in light, where #ffb000 is under 2:1.
  - The light `--color-accent` is **#b52412**. The design's #d8321f is under 4.5:1 for small text on the light surfaces.
- Fonts come from `next/font/google` as CSS variables: `--font-body` (Geist), `--font-heading` (Instrument Serif) and `--font-mono`
  (Geist Mono). h1 to h4 use the heading font automatically.
- The theme is `data-theme` on `<html>`. A script in `app/layout.tsx` applies the saved choice (`localStorage["qm:theme"]`) before
  paint. `<ThemeToggle>` switches it, and `applyTheme()` / `readTheme()` are exported.
- `prefers-reduced-motion` turns off transitions and animations globally.

## Base classes (recreating the missing `_ds/modernist` sheet)
| class | use |
|---|---|
| `.btn` | Base button. Square, 44px minimum height, Geist 500. Works on `<a>` too. |
| `.btn-primary` | The amber CTA: amber on near-black in dark, amber text on black in light. |
| `.btn-secondary` | Outlined. |
| `.btn-ghost` | Text-style button in the amber link colour. 28px minimum height, for inline use such as "Parent: Growth". |
| `.btn-icon` | 44×44 square. Combine it with `.btn-secondary` and **always** give it an `aria-label`. |
| `.btn-danger` / `.btn-danger-outline` / `.btn-outline` | Kill-switch styles: filled red for the treasury, red outline for quarantine, ink outline for freeze. Not in the design system file, but the designs use these looks inline. |
| `.field` + `.field-label` (+ `.field-hint`) | Label wrapper. Use `<label className="field"><span className="field-label">…</span><input className="input"/></label>`. |
| `.input` | Input, select or textarea. 44px minimum height and 16px text, so iOS doesn't zoom. |
| `.dialog`, `.dialog-backdrop`, `.dialog-actions` | Modal surface. Prefer `<Dialog>` / `<ConfirmDialog>`, which use native `<dialog>` with a focus trap and Esc. |
| `.sr-only`, `.mono` | Utilities. |

## Chrome
**`app/console/layout.tsx` already wraps every `/console/*` route in `<ConsoleShell>`** with the nav, org line and approvals badge.
Console pages render only their content and start with `<PageHeader>`. Don't render a second shell or another `<main>`. The
landing page and `/try` use `<SiteHeader>` and their own `<main>`. Keep `<main>` there, because `dev/g4-timing.mjs` clicks
`main a[href="/try"]`.

| component | props | design source | notes |
|---|---|---|---|
| `ConsoleShell` | `currentPath`, `children`, `nav?` (`CONSOLE_NAV`), `orgLine?`, `user?`, `badges?: Record<href, string\|number\|null>` | Console: `<aside>` + `<main>` | Sticky sidebar at 900px and wider. Below that, the nav folds behind a "Menu" button. Has a skip link, and `<main id="qm-main">`. |
| `CONSOLE_NAV`, `NavItem`, `isCurrent` | `{href,label,gap?,exact?}` | Console `NAV` | Add routes here as screens land. The design's "Developers" and "Live story" have no route yet. |
| `SiteHeader` | `suffix?` (e.g. "Sandbox"), `children?` (right slot, e.g. the timer), `homeHref?` | TryIt / Directory top `<nav>` | Includes the theme toggle. |
| `PageHeader` | `kicker?`, `title`, `description?`, `actions?` | Console `<header>` (kicker + h1) | The only `<h1>` on a page. |
| `Logo`, `ThemeToggle` | `href?`, `suffix?` / `className?` | Lantern mark + wordmark; the moon/sun icon button | |

## Shared components (Components design)
| component | props | binds to | notes |
|---|---|---|---|
| `TreeNodeCard` | `node: TreeNode`, `selected?`, `onSelect?(id)` | `useTree().nodes`, `.selected`, `.select` | Becomes a `<button aria-pressed>` when `onSelect` is set. The bar shows the share of the cap that's left. The bottom line is `statusReason`, or the expiry for active nodes. A `null` cap shows "No cap" without a bar. Revoked and expired cards use a dashed outline instead of the design's 0.6 opacity, which failed contrast. |
| `StatusChip` | `status: TreeNode['status']` | node status | ■ Active, ❄︎ Frozen, ▲ Quarantined, ✕ Revoked, ◌ Expired, ● Used up (`STATUS_CHIP`). |
| `FinalityChip` | `stage: FinalityStage`, `note?: true\|string` | `Receipt.stage`, `PaymentRun.stage` | Five cells plus the label from `STAGE_LABEL` (Signed, Submitted, Sequenced, **Batched to L1**, **ZK-verified**, Failed, Dropped). These are format.ts's plain labels rather than the design's "Virtual"/"Verified". `note` shows the typical time (`STAGE_ETA`). Hovering gives `STAGE_TEXT`. |
| `FinalityLadder` | `stage`, `steps?: {stage,at,note?}[]`, `startedAt?`, `failedReason?`, `finalityNote?` | `useSandbox().payment.ladder` and `.finalityNote`, or a receipt in the detail drawer | With `startedAt`, times show as "+1.2 s". Without it, they show as clock times. Unreached stages show their typical time. |
| `ReceiptRow` | `receipt: Receipt`, `onOpen?(id)`, `selected?`, `showDate?`, `showPurpose?`, `purposeText?` | `useReceipts().items` | For signed or submitted receipts it adds "Still settling. Don't pay again." `Receipt.purpose` is a hash, so pass `purposeText` when you have the words. |
| `RefusalCard` | `reason?`, `code?`, `layer?: browser\|vendor\|facilitator\|chain`, `title?`, `tried?`, `rule?`, `budget?`, `tx?`, `explorerUrl?` | `useSandbox().attacks[k]` (`attempt` → `tried`, plus `reason`, `layer`, `code`), a failed `PaymentRun`, or an `Alert` | The heading and the rule that held come from `refusalCopy(code, reason)` unless you pass them. The kicker depends on the layer, so a facilitator refusal reads "simulated, no gas spent". With no tx it says no gas was spent. |
| `RefusalRow` | `reason?`, `code?`, `text?`, `tx?`, `explorerUrl?` | Feeds and logs (red team, story) | The compact "BLOCKED" line. |
| `KillSwitchButton` | `scope: branch\|agent\|treasury`, `target?`, `onConfirm(reason)`, `status?`, `result?: TxResult`, `error?`, `doneAt?`, `disabled?` | `useKill()` | Owns its own confirm dialog, which requires a reason of at most 200 characters. Wire it to the new **`useKill().send(request, labels)`**, which posts without the hook's `confirming` step. See below. |
| `ApprovalCard` | `approval: Approval`, `vendor?: Vendor`, `verified?`, `busy?`, `result?`, `explorer?` (Org.explorer), `onApprove(id)`, `onReject(id)`, `confirm?` | `useApprovals()`: `busy[a.id]`, `results[a.id]`, `approve`, `reject` | Approve and Reject each confirm in a dialog first. The badge appears only when `vendor` or `verified` is given. |
| `VerifiedBadge` | `verified`, `score?`, `reason?`, `blocked?` | `Vendor.verified`, `reputationOf(vendor)`, `Vendor.verifiedReason` | A filled ✓ for verified, dashed for unverified. `blocked` adds "can't be paid" in red. |
| `AlertRow` | `alert: Alert`, `showDate?` | `useAlerts().alerts` | Actions: ▲ Quarantined, ❄︎ Branch frozen (`trip`), ◌ Watching (`none`). |

## Primitives
| component | props | notes |
|---|---|---|
| `Amount` | `value` (atomic string or bigint, or null), `unit?`, `nullText?` | Uses `formatAtomic` with a minimum of 3 decimals ("10000" → 0.010). Screen readers still hear "tUSD8" when `unit` is off. |
| `Addr` | `address`, `label?`, `explorer?` (Org.explorer), `copy?` | Short form, with a copy button and an explorer link when there's an explorer. |
| `TxLink` | `tx`, `explorerUrl`, `label?`, `none?`, `copy?` | Renders "0x5ad1…fe01 ↗", or "· no explorer on this chain" when `explorerUrl` is null (fork). With no tx it renders `none`. |
| `CopyButton` | `text`, `label?`, `what?` | Shows "Copied" and announces it politely. |
| `Countdown` | `until` (unix s, ms, ISO or Date), `format?: clock\|words`, `expiredText?`, `onExpire?` | `clock` gives mm:ss and ticks every second. `words` gives "in 9 min". |
| `Time` | `at`, `seconds?` | Local HH:MM as a `<time>`. Server/browser time-zone differences are ignored at hydration. |
| `Section` | `title`, `id?`, `action?`, `level?: 2\|3` | The console heading with a rule under it and an optional right-hand link. |
| `StatGrid` + `Stat` | `label`, `value`, `note?`, `noteTone?: muted\|amber\|accent` | The overview tiles. |
| `Banner` | `title`, `icon?`, `tone?: neutral\|amber\|accent`, `children?` | For example the frozen-branch notice. Has `role="status"`. |
| `LoadingState` / `EmptyState` / `ErrorState` | `label`, `stats`, `rows` / `title`, `body`, `action` / `title`, `body`, `onRetry`, `extra` | The Console design's preview states. `ErrorState`'s default body says nothing changed, which is true for reads only. |
| `StaleNote` | `stale`, `updatedAt`, `error?` | For `Polled<T>`. Shows "Couldn't refresh… showing what we had at 10:16". |
| `InlineError` | children | Action errors. Has `role="alert"`. |
| `Dialog` / `ConfirmDialog` | `open`, `onClose` / `title`, `body`, `confirmLabel`, `tone`, `onConfirm(reason)`, `onCancel`, `reason?`, `busy?`, `error?` | Native `<dialog>` with a focus trap, Esc, and closing on a backdrop click. |
| helpers | `amount3`, `cap1`, `clock`, `dayClock`, `perText`, `payeeName`, `refusalCopy`, `reputationOf`, `toMs`, `remainingPct`, `killCopy` | |

## Wiring notes for the screen agents
- **Kill switches:** keep one `useKill()` per page. Pass state only to the switch that was used:
  ```tsx
  const kill = useKill();
  const st = (action: KillRequest["action"]) => (kill.pending?.action === action ? { status: kill.status, result: kill.result, error: kill.error } : {});
  <KillSwitchButton scope="branch" target={node.delegateLabel} onConfirm={(reason) => kill.send({ action: "tripDelegation", delegationHash: node.id as `0x${string}`, reason }, { node: node.delegateLabel })} {...st("tripDelegation")} />
  <KillSwitchButton scope="agent" target="Research" onConfirm={(reason) => kill.send({ action: "quarantineAgent", agent, reason }, { agent: "Research" })} {...st("quarantineAgent")} />
  <KillSwitchButton scope="treasury" onConfirm={(reason) => kill.send({ action: "tripRealm", reason })} {...st("tripRealm")} />
  ```
  If two branch switches are on one page, also compare `kill.pending.delegationHash`. The old `<KillDialog kill={kill}/>` (request →
  confirm flow) is restyled and still works.
- **Approvals:** `<ApprovalCard approval={a} vendor={vendors.find(v => v.payTo.toLowerCase() === a.payee.toLowerCase())} busy={busy[a.id]} result={results[a.id]} explorer={org?.explorer} onApprove={(id) => approve(id)} onReject={reject} />`.
  Escrow approvals can pass `verified`.
- **Sandbox (/try):** use `FinalityLadder stage={p.stage} steps={p.ladder} startedAt={p.startedAt} failedReason={p.reason} finalityNote={p.finalityNote}`.
  For each attack, use `RefusalCard tried={a.attempt} reason={a.reason} layer={a.layer} code={a.code}`, but only when `status === "refused"`.
  `accepted` means the attack worked, which is a bug, so say so plainly. Show the session timer as `Countdown until={session.expiresAt}`. **Keep every
  `data-testid` / `data-phase` / `data-status` attribute, and keep `main a[href="/try"]` on the landing page** (g4-timing).
- **Polling states:** use `loading && !data` → `LoadingState`, `error && !data` → `ErrorState onRetry={refresh}`, `stale` → `StaleNote`,
  and empty data → `EmptyState`. The design's copy for each screen is in `Console Lookout.dc.html` (`EMPTY`, `ERR`).
- **Time-dependent text** (countdowns, "expires in") differs between server and client. Render it through `Countdown` or `Time`, or
  put `suppressHydrationWarning` on the element.
- **Accessibility:** colour never carries meaning alone. Every status has an icon and a word, and every icon-only button needs an
  `aria-label`. Touch targets are at least 44px, except `.btn-ghost`, which is at least 28px. Use one `<h1>` per page (`PageHeader`).
  Everything has been checked at 390px with no horizontal scroll.

## Things in the designs with no real data yet
- **Receipt "purpose" text.** The wire has a `purpose` hash only. Rows show "tag 0x8d3f…" unless you pass `purposeText`.
- **Verified-badge score.** `reputationOf()` reads `Vendor.reputation.score` (the VerifiedPayeeRegistry's cached score, additive), falling back to a score in `Vendor.verifiedReason`.
- **Approval card "Over Research's 0.008 per-purchase limit by 0.002".** We show `Approval.reason` as sent.
- **Reject with a reason.** `useApprovals().reject(id)` takes no reason, so the reject dialog doesn't ask for one.
- **Alerts.** `Alert.action` is only `quarantine`, `trip` or `none`. The design's separate "freeze" action maps to `trip` (❄︎ Branch frozen).
- **Receipt detail extras.** The lineage needs per-hop signatures (`sig 0x3a7c… ✓`) and the ladder needs per-stage timestamps. A
  `Receipt` has `authorityChain` hashes only, and no stage times.
- **Overview stats.** "Spent today" and "Spent this week" have no endpoint. Derive them from receipts or leave them out.
- **Kill switch.** Undo is `POST /api/kill/reset`; revoke is `POST /api/revoke` through `<RevokeButton>` (typed-label confirm,
  enabled only where `TreeNode.revokeBy` is set: demo-treasury grants and sandbox sessions).
- **Nav.** "Developers" and "Live story" have no route. "Maya · CFO" isn't in `Org` (only the `cfo` address is). The shell shows "Demo org · CFO view".
