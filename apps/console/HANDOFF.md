# apps/console: handoff (Phase 4, headless layer)

Scope as re-set by the owner: the **headless layer** any design can plug into. That means a typed gateway client and mocks, hooks per screen,
format helpers, and bare semantic pages per route. The visual design comes later from Claude Design. Its components should bind to the
hooks below and replace `src/components/*` and the page markup. Keep the `data-testid` / `data-*` attributes on `/try`, because
`dev/g4-timing.mjs` drives them.

## G4 result (measured 2026-11-21, local fork, real payment)
These runs used a headless Chrome over CDP (`dev/g4-timing.mjs`) against `next build && next start`, with the gateway routes served by
`dev/fork-gateway.ts` and the real fork facilitator and vendors (`fork-stack.sh up 21`). Each run went landing → "Try it" → Start →
Pay → **settled on chain** → the three break-it attempts.

| run | viewport | reading pauses | landing → settled | click Start → settled | Pay click → settled | break-it |
|---|---|---|---:|---:|---:|---|
| 1 | 390×844 (phone) | none | **10.7 s** | 9.1 s | 7.4 s | 3/3 refused |
| 2 | 1280×800 | 8 s before each of 3 clicks | **31.9 s** | 14.7 s | 6.4 s | 3/3 refused |

G4 (under 2 min, nothing installed) is met with a wide margin. A cold fork adds about 12 s to the first `/verify`, because anvil fetches
remote state lazily (see the facilitator log). On a warm fork, verify takes about 1.4 s. Aevum itself took about 13 s per payment in the
showcase. Landing page: TTFB 40 ms, load 0.5 s, about 135 KB of JS transferred.

The refusals were shown as follows. All three came from the real fork stack, not from client-side checks:
- **ShadyData** (unverified payee): refused by the facilitator's simulation of the chain with "The payee isn't on the verified payee list
  for this budget. (VerifiedPayeeEnforcer:payee-not-verified)". No gas was spent.
- **Over the cap**: the browser signs 0.06 tUSD8 against the 0.05 cap and POSTs it to the facilitator's `/verify`. It was refused with
  "This payment would exceed a spending cap in the delegation chain. (ERC20TransferAmountEnforcer:allowance-exceeded)".
- **Replay**: the same PAYMENT-SIGNATURE was sent again. The vendor refused it with "This payment has already been used for an earlier
  request…".

Screenshots: `dev/screenshots/*.png` (phone) and `dev/screenshots/desktop/*.png` cover the landing page, try, session, paid, break-it,
console, tree, receipts, red team and policy. They show the bare, unstyled markup.

## Run it
```bash
# A. Designers: no backend at all (in-browser mocks; payments simulated)
NEXT_PUBLIC_QM_MOCK=1 pnpm --filter @quartermaster/console dev

# B. Against the real gateway (services/gateway, default http://127.0.0.1:4500)
NEXT_PUBLIC_GATEWAY_URL=http://127.0.0.1:4500 pnpm --filter @quartermaster/console dev

# C. Real sandbox payments on a fork before the gateway exists
bash scripts/fork-stack.sh up 21                       # anvil :8581, facilitator :8421, vendors :4121
QM_RPC_URL=http://127.0.0.1:8581 QM_FACILITATOR_URL=http://127.0.0.1:8421 QM_VENDORS_URL=http://127.0.0.1:4121 \
  pnpm --filter @quartermaster/console gateway:fork     # :4521; refuses any chain but 440050
NEXT_PUBLIC_GATEWAY_URL=http://127.0.0.1:4521 pnpm --filter @quartermaster/console build
QM_PROXY_ALLOW=http://127.0.0.1:4121,http://127.0.0.1:8421 pnpm --filter @quartermaster/console start -- -p 3021
pnpm --filter @quartermaster/console g4                 # node dev/g4-timing.mjs [base] [outDir]; env READ_MS, WIDTH, HEIGHT
pnpm --filter @quartermaster/console exec tsx dev/sandbox-smoke.ts   # same flow from Node, no browser
bash scripts/fork-stack.sh down 21

pnpm --filter @quartermaster/console typecheck && pnpm --filter @quartermaster/console test   # 7 tests
```
`dev/fork-gateway.ts` works on a fork only. It overwrites the treasury Kernel's ECDSA root-validator owner with a throwaway key
(`anvil_setStorageAt`), signs a root grant to a throwaway "sandbox issuer", and redelegates 0.05 tUSD8 for 30 min to each session key.
It never broadcasts. Every other route comes from the mock.

Env:
| var | where | default | meaning |
|---|---|---|---|
| `NEXT_PUBLIC_GATEWAY_URL` | build | `http://127.0.0.1:4500` | gateway origin (routes under `/api`) |
| `NEXT_PUBLIC_QM_MOCK` | build | off | `1` = in-browser mock gateway, simulated payments |
| `NEXT_PUBLIC_VENDOR_TRANSPORT` | build | `auto` | `direct` / `proxy` / `auto` (direct, falling back to the proxy per origin on a network or CORS failure) |
| `QM_PROXY_ALLOW` | server | none | origins `/api/x402-proxy` may reach (vendors + facilitator). Loopback is allowed automatically only when `NODE_ENV` isn't production |

## Files
- `src/lib/config.ts`: env, poll intervals, storage keys.
- `src/lib/api.ts`: `createGatewayClient()` / `gateway()`. Every JSON response is validated with `@quartermaster/api`, and SSE runs
  over fetch (so it can carry the admin token and the mock can serve it). It also has `GatewayError`, `downloadText` and the admin
  token helpers.
- `src/lib/format.ts`: amounts (`formatAtomic`, `formatTusd`, `parseTusd`, BigInt only), `shortAddress` / `shortHash`, `explorerTx`
  / `explorerAddress`, stage labels and texts (`STAGE_LABEL`, `STAGE_TEXT`, `STAGE_ORDER`, `stageReached`), `relativeTime`,
  `expiryText`, `countdown`, `formatDuration`, `periodText`, `NODE_STATUS_TEXT`, the `*_TONE` maps (good/info/warn/bad/muted) and
  `plainError`.
- `src/lib/sandbox.ts`: `SandboxController`, the framework-free state machine (documented below).
- `src/lib/rails.ts`: the live x402 erc7710 rail (in-browser signing) and the simulated rail for mock mode.
- `src/lib/transport.ts`: direct / proxy / auto vendor transport. `src/app/api/x402-proxy/route.ts` is the same-origin relay. It only
  sends GETs to resources and POSTs to `/verify` (never `/settle`), only to allowlisted origins, and carries PAYMENT-SIGNATURE in the
  JSON body, so neither CORS nor our 16 KB header limit matters.
- `src/mocks/fixtures.ts` holds real hashes and refusal texts from `docs/evidence`. `src/mocks/gateway.ts` is the stateful mock: the
  tree drains while it's polled, kill switches freeze subtrees, approvals change state, runs stream over SSE, and policy previews are
  produced by a deterministic parser.
- `src/hooks/*`: the hooks (below). `src/components/bare.tsx` and `KillDialog.tsx` are throwaway markup.
- `dev/fork-gateway.ts`, `dev/sandbox-smoke.ts`, `dev/g4-timing.mjs`, `test/mocks.test.ts` (every route is schema-checked through the
  real client; the sandbox machine is tested end to end on the simulated rail; format helpers are covered).

Routes (all bare): `/` (server component, no JS needed), `/try`, `/console`, `/console/tree`, `/console/approvals`,
`/console/receipts`, `/console/alerts`, `/console/redteam` (showcase + red team), `/console/policy`, `/console/setup`,
`/console/vendors`.

## Hook APIs (`import { … } from "@/hooks"`)
Every polled hook returns `Polled<T>`: `{ data, error, loading, stale, updatedAt, refresh }`. Here, `error` is one plain sentence, and
`stale` means the last poll failed but `data` still holds the previous good answer. Polling pauses while the tab is hidden, and requests
never overlap.

| hook | polls | extra fields / actions |
|---|---|---|
| `useHealth()` | 15 s | — |
| `useOrg()` | 30 s | `org` |
| `useVendors()` | once | `vendors`, `verified`, `unverified` |
| `useTree()` | **3 s** | `nodes`, `roots: TreeItem[]` (nested, `children`, `depth`), `byId`, `selected`, `select(id\|null)` (drawer), `subtreeOf(id)` |
| `useReceipts({pageSize?})` | 5 s (first page) | `items`, `hasMore`, `loadMore()`, `exportCsv()`, `exporting`, `exportError` |
| `useAlerts()` | 5 s | `alerts`, `critical` (action ≠ none) |
| `useApprovals()` | 5 s | `approvals`, `pending`, `busy[id]: "approving"\|"rejecting"`, `results[id]: {ok,text,delegationHash?,tx?}`, `approve(id, {signature?})`, `reject(id)` |
| `useKill()` | — | state machine `status: idle → confirming → sending → done \| error`; `freezeBranch(hash, reason, label?)`, `quarantineAgent(addr, reason, label?)`, `freezeTreasury(reason)`, generic `request(KillRequest)`, `confirm()`, `cancel()`; `description` (plain sentence for the dialog), `result: TxResult`, `error` |
| `useRun("showcase"\|"redteam")` | SSE | `status: idle → starting → running → done \| error`; `start(cases?)`, `stop()`, `events: RunEvent[]`, `pass` (from the final event), `runId`, `startedAt`, `finishedAt`, `error` |
| `usePolicyPreview()` | — | `status: idle → loading → ready \| error`; `preview(text, parent?)`, `result: PolicyPreview`, `reset()`. Never signs. |
| `useSetupWizard(signer?)` | — | `step: idle → connecting → connected → planning → planned → signing → signed → submitting → done` (any step → `error`); `connect()`, `makePlan(initialGrant?)`, `sign()`, `submit()`, `back()`, `reset()`, `owner`, `plan`, `signature`, `result`. Its default signer is the injected wallet via viem (`personal_sign` over the 32-byte UserOp hash). You can pass a `WizardSigner` to use wagmi/RainbowKit instead. |
| `useAdminToken()` | — | `token`, `setToken()` (sessionStorage only; sent as `Authorization: Bearer`) |
| **`useSandbox()`** | — | below |

### useSandbox (judge flow)
There is one `SandboxController` per tab. The hook resumes this tab's session from sessionStorage when it mounts.
```
phase: idle ─start()→ creating-key → requesting-session → loading-vendors → ready
       ready ─pay(key?)→ paying → paid | payment-failed   (pay() again from either)
       → expired (session past expiresAt; start() again)   · error (start failed; `error` says why) ─reset()→ idle
attacks[kind].status: idle → running → refused (expected) | accepted (attack worked = bug) | error (couldn't be tried) | needs-payment
```
- Actions: `start()`, `selectVendor(key)`, `pay(key?)`, `attack(kind)`, plus the shorthands `tryUnverifiedPayee()`, `tryOverCap()`,
  `tryReplay()` and `reset()` (which throws the key away).
- Data:
  - `mode`: "live" or "simulated".
  - `address`: the session key's address.
  - `session`: the `SandboxSession`.
  - `limits`: plain-English caveats from the SDK's `describeDelegation` on the session chain.
  - `vendors` and `selectedVendor`.
  - `spent` and `remaining`, both atomic.
  - `transport`: "direct" or "proxy".
- `payment` is the latest `PaymentRun` (`payments` holds all of them, newest first). Its fields:
  - `status`: running, settled or failed.
  - `stage`, plus `ladder: {stage, at, note}[]`, where stage runs signed → submitted → sequenced → virtual → verified, or failed.
  - `tx`, `explorerUrl` (null on a fork) and `settlementId`.
  - `reason` and `layer` (browser, vendor, facilitator or chain).
  - `delivered`: the vendor's body. It's untrusted, so render it as text only.
  - `finalityNote`. After sequenced, the hook polls `GET /api/settlements/:id` until verified, for up to 3 min. On a fork (chain
    440050 or 31337) it stops at sequenced and sets this note.
- `attacks: Record<"unverified-payee"|"over-cap"|"replay", AttackRun>`, with `{title, attempt, status, reason, layer, code, at, ms}`.
- `timing` has these fields:
  - `startedAt`, `keyAt`, `sessionAt`, `vendorsAt`, `firstSignedAt`, `firstSequencedAt` and `firstVerifiedAt` (all ms since epoch).
  - `clickToSettledMs`: Start click → first sequenced.
  - `pageToSettledMs`: navigation start → first sequenced. This is the G4 figure.
- Key custody: `generatePrivateKey()` runs in the browser. The key is stored only in `sessionStorage["qm:sandbox:v1"]`, and the gateway
  sees only the address. The break-it attempts deliberately skip the SDK's client-side pre-checks, so the refusal comes from the
  facilitator (chain simulation) or the vendor.

## Bundle notes
- The console's own dependencies are now only next, react, react-dom, viem, zod and the three workspace packages, plus tsx for dev.
  **I removed wagmi, RainbowKit, @tanstack/react-query and @aevum-kit/aevum** (the setup wizard uses viem's injected transport). The
  starter kit's pages are deleted. NOTICE.md's "kit's notice" table still describes the kit as shipped, so it stays as is.
- The console imports only `@quartermaster/x402-aevum/browser` and `@quartermaster/sdk/browser` (73b1379). The build has no `node:*`
  imports.
- The mock is loaded with a dynamic `import()` only when `NEXT_PUBLIC_QM_MOCK=1`.
- `next build` printed a **Next.js security advisory for 16.4.3** and asks to run `next upgrade --agent=security`. I didn't upgrade.
  That's the lead's call, since it changes the pinned version and the lockfile. The advisory blocks the first `next build` after each
  change; a retry builds.

## Contract notes and proposed changes (packages/api)
1. **Error body.** The contract has no error schema. The client reads `{ error: string, code?: string }`, falling back to `message`.
   Proposal: add `ApiError = z.object({ error: z.string(), code: z.string().optional() })`.
2. **Admin auth.** The contract says "admin token" but names no header. The console sends `Authorization: Bearer <token>` (set on
   `/console/redteam`, kept in sessionStorage). The gateway must accept that, and allow it plus `last-event-id` in CORS.
3. **SSE.** The client reconnects with `Last-Event-ID: <seq>` and drops duplicate `seq` values, so the gateway should resume after that
   seq. Lines are `data: <RunEvent JSON>`, and the final event has `done: true`.
4. **Org.explorer on a fork.** Return `""` when there is no explorer, so the UI shows no dead links. The schema allows it.
5. **Setup signature.** The wallet signs with `personal_sign` over the 32-byte UserOp hash (EIP-191). Kernel v3.1's ECDSA validator
   accepts that as well as a raw hash signature, but the gateway must not re-wrap it.
6. **Settlement.finality.** Return `null` where finality isn't tracked. The console doesn't rely on that, though; it uses `org.chainId`
   to detect a fork.
7. **Sandbox session caveats.** The console uses the session link's own caveats, plus the root's payee rules, for `limits`. Keep the
   VerifiedPayee caveat on an ancestor (erc8004 mode): the browser passes `caveatArgs.erc8004AgentId(agentId)` for
   `VerifiedPayeeEnforcer`, taking the agent id from `extra.erc8004AgentId`, else `Vendor.agentId`.
8. **Org.contracts** must include `ERC20TransferAmountEnforcer`, `RedeemerEnforcer`, `LimitedCallsEnforcer`, `PurposeTagEnforcer`,
   `CircuitBreakerEnforcer` and `VerifiedPayeeEnforcer`. The browser builds the payment leaf from them.

## Needed outside apps/console
- **Vendors CORS** (services/vendors, not mine). For direct browser payments, add `hono/cors` on the paid routes with
  `allowHeaders: ["PAYMENT-SIGNATURE", "Content-Type"]` and `exposeHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"]`. The facilitator's
  `POST /verify` also has no CORS. **Until then, `auto` falls back to `/api/x402-proxy`, which is how G4 was measured.** On a Vercel
  deploy, set `QM_PROXY_ALLOW=<public vendors origin>,<public facilitator origin>`.
- The facilitator's first `/verify` on a cold fork takes about 12 s. That's anvil fetching remote state lazily, not our code.
- `pnpm -r --filter "./packages/*" … exec tsc` fails on `packages/aevum`, which has no tsconfig.json (pre-existing). Run it with
  `--filter "!./packages/aevum"`.
- `pnpm install` rewrote `pnpm-lock.yaml`: it dropped wagmi and RainbowKit from the console, and picked up the gateway agent's new
  package. Commit the lockfile together with the console.

## NOTICE entries
There are no new third-party packages. The console's direct dependencies are already listed in NOTICE.md:
- next 16.4.3, react and react-dom 19.2.0, viem 2.57.12: MIT.
- zod 4.6.7: MIT.
- tsx 4.23.15 (dev): MIT.
- Workspace packages: MIT.

Suggested NOTICE edit: change the `@rainbow-me/rainbowkit`, `wagmi` and `@tanstack/react-query` rows to "kit only, removed from the
console". `dev/g4-timing.mjs` drives a locally installed Chrome or Edge over the DevTools protocol, with no npm dependency.

## What the lead must do
1. Review and commit `apps/console/**` and `pnpm-lock.yaml`. Decide whether to commit `dev/screenshots/` (1.2 MB).
2. Decide on the Next.js security upgrade.
3. Ask the vendors owner for CORS (above), or keep the proxy and set `QM_PROXY_ALLOW` on the deployment.
4. When services/gateway is up, run mode B and `pnpm --filter @quartermaster/console g4` against it, with the gateway's public vendors
   and facilitator in `QM_PROXY_ALLOW`.
5. Hand the hook table above to the design pass.

No processes are left running. The fork stack 21, the fork gateway on :4521 and next on :3021 are all stopped. Nothing was committed,
pushed, deployed or broadcast to 44005.
