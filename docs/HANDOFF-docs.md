# Phase 5 docs: status (docs agent, 2026-12-01)

Scope: `README.md`, `docs/**` (except `docs/security/**`, owned by the security agent), `NOTICE.md` if something is
missing. No code changes, deploys, commits, pushes or posts.

## Status: done
- [x] README.md rewrite (problem, quickstart, 4 Mermaid diagrams, workflows, addresses, 20 txs, integration notes,
      limitations, env table, layout, tests, roadmap, licenses, starter-kit credit)
- [x] docs/api/sdk.md, facilitator.md, gateway.md, mcp.md
- [x] docs/EVIDENCE.md (deployments, ERC-8004 registrations, 20 curated txs, gates, all 15 settled payments,
      measurements, test counts, soak placeholder, missing-evidence list)
- [x] docs/README.md (index)
- [x] docs/ecosystem/discord-announcement.md, qday-issues.md (incl. faucet), npm-publish-plan.md
- NOTICE.md: nothing missing found.

## Test counts (2026-12-01, read-only)
TypeScript unit: 345 passed, 29 skipped (need a chain). Forge (non-fork) re-run exit 0, but the working tree held the
security agent's uncommitted tests, so the docs quote the last recorded 62.

## Owner fill-ins
- EVIDENCE §1: video URL, judged commit; make the repo public.
- EVIDENCE §8: soak stats (another agent).
- qday-issues #4 and #6: paste the exact verifier error and the faucet bot-check error before filing.
