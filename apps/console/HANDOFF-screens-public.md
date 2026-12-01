# Public screens (landing, /try, /story): status

Status: **done.** tsc clean, vitest 23/23 (4 files), mock `next build` green, G4 measured on a local mock `next start`. Nothing committed,
pushed or deployed. No servers left running.

## Files (only my routes, plus one test)
- `/`: `src/app/page.tsx` → `src/app/_landing/Landing.tsx`, `landing.css`, `feed.ts`.
- `/try`: `src/app/try/page.tsx`, `parts.tsx`, `board.tsx`, `try.css`, `layout.tsx` (metadata).
- `/story` (new): `src/app/story/page.tsx`, `beats.ts`, `recorded.ts` (fixture), `story.css`, `layout.tsx`.
- `test/story.test.ts`. No changes to `src/components/qm`, the shell, hooks, mocks, packages or services.

## G4 (mock build, `node dev/g4-timing.mjs http://127.0.0.1:3077`)
| viewport | reading pauses | landing → settled | Start → settled | Pay → settled | break-it |
|---|---|---:|---:|---:|---|
| 390×844 | none | 5.5 s | 2.5 s | 1.9 s | 3/3 refused |
| 1280×800 | 8 s × 3 | 31.4 s | 10.4 s | 1.8 s | 3/3 refused |
Mock payments are simulated, so these figures check the flow, not Aevum latency (the real figure is 25.7 s in docs/evidence/G4-44005.md).
Landing JS grew from about 135 KB to 283 KB (mock build, which also loads the mock chunk), because the landing now hydrates the scroll
effects and polls receipts and alerts for the watch log.

## Behaviour notes
- `/try`: one click per step, as before. Start is the Step 1 button. After `ready` the page goes straight to Step 2 (Buy). Step 3
  appears once the first payment settles, so g4-timing needs no extra clicks. `[data-testid=pay]` is on the selected verified vendor's Buy
  button. Every data-testid / data-phase / data-status / data-stage / data-click-ms / data-page-ms attribute is kept.
- The state board has one card per real `SandboxPhase` plus the attack statuses. The current one is marked "You are here".
- `/story` shows the recorded run (`recorded.ts`), made from docs/evidence/showcase-44005.json through services/gateway's `parseLine`, so
  it matches the live SSE format. "Run it live" asks for the admin token (sessionStorage via useAdminToken; mock mode doesn't need one)
  and follows `useRun("showcase")`. Keys: ←/→ and Space. At 900 px and wider the page is pinned to the viewport for projectors.
- The landing watch log uses live receipts and alerts. It falls back to recorded evidence rows, labelled RECORDED, when the gateway is
  unreachable or has fewer than 3 entries.

## Data gaps
- Sandbox sessions have no tx or delegation hash, so the design's "Created · tx 0x4b1e…" line shows the session key instead.
- Alerts have no payee or amount, so landing log refusals show "—". Who froze a branch (lookout or CFO) isn't in `Alert`, so a trip reads
  "Branch frozen by a guardian".
- Story: RunEvents carry no finality stage. Stages come from matching `useReceipts` by tx, with Sequenced as the fallback. Research's
  per-purchase limit and the per-hop signatures aren't in the events.
- Design-only items left out: the TryIt "Refusal moment, two options" exploration (the poster style is used, via RefusalCard). The board's
  "Quarantined" card was dropped and the "Frozen budget" card folded into "Payment failed", because the sandbox machine has neither state.
