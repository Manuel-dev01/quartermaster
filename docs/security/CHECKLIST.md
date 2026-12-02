# G5 security checklist (Phase 5, 2026-12-01)

**Legend:**
- **PASS**: done, with evidence.
- **PASS*** : passes, with a documented residual risk.
- **OPEN (lead)**: needs an owner or lead action (a broadcast, a deploy, or a change in a file this pass doesn't own).
- **RUNNING**: the check is still in progress.

Related documents:
- [`THREAT_MODEL.md`](../../THREAT_MODEL.md)
- [`slither-phase5.md`](slither-phase5.md)
- [`slither-phase1.md`](slither-phase1.md)
- [`HANDOFF-phase5.md`](HANDOFF-phase5.md)

## Contracts

| # | Check | Result | Evidence |
|---|---|---|---|
| C1 | Slither on `contracts/src` | **PASS**: 6 results, all accepted as in Phase 1; no medium or high finding open | [slither-phase5.md](slither-phase5.md) |
| C2 | Unit, fuzz, invariant and integration suite (local) | **PASS**: 66/66 | `cd contracts && forge test --no-match-path 'test/fork/*'` |
| C3 | Invariants I1–I7 at 100,000 runs × depth 64 | **PASS**: 7/7 (I1, I2+I6, I3, I4, I5 in the delegation suite; I7 in the escrow suite), 100,000 runs and 6.4M calls each, 0 reverts, 0 failures. Wall time 4 h 31 min (finished 2026-12-02). | `FOUNDRY_PROFILE=deep forge test --match-path "test/invariant/*"` (`[profile.deep]` in `contracts/foundry.toml`; CI unchanged) |
| C4 | Shanghai opcode check, our bytecode and third-party | **PASS**: 78 blobs / 64 files and 36 blobs / 38 files | `tools/check-shanghai.mjs` (same invocations as `.github/workflows/ci.yml`) |
| C5 | Manual review: QM-01 escrow refund of passed work (Medium) | **PASS*** in source, with tests. **OPEN (lead):** the live escrow `0x96A4…12fb5` keeps the old behaviour until it's redeployed. The recommendation is to document it and not redeploy before judging. | `test_QM01_passedWorkIsNeverRefundable_evenAfterDeadline`, `testFuzz_QM01_refundRule` |
| C6 | Manual review: QM-02 quarantine bypass with a stolen key (Low, design) | **PASS*** documented; tripping the parent link stops it | `test_QM02_compromisedKey_quarantineBypassed_tripParentLinkStops` |
| C7 | Admin powers listed and bounded | **PASS***: since 2026-12-01 every admin role (DM pause, VerifiedPayeeRegistry `setReviewers`, ERC-8004 UUPS upgrades) is held by the treasury Kernel `0xC193…5A68` and needs a CFO-signed UserOp; qm-ops holds none. DM pause is stop-only. The residual is one root of trust: the CFO key (THREAT_MODEL §8–9). | `test_adminPause_onlyStops`; DM accept [0x247ff9d8…](https://explorer-test.qday.info/tx/0x247ff9d86215f6f10eed561e6ffb6d0d036b40f58ca96be1c970c9ce7262736c), VPR accept [0x179e45a2…](https://explorer-test.qday.info/tx/0x179e45a246612b217fe4434a363f47b5c411eb12b6b5d9ec0a352b2e334f4c5e), Identity [0xda4a248c…](https://explorer-test.qday.info/tx/0xda4a248cd6cb5081c8fb8b24208bb37e9e419b5355628ac09780d48388932d51); `contracts/script/HandOverOwnership.s.sol` |

## Off-chain

| # | Check | Result | Evidence and notes |
|---|---|---|---|
| O1 | No keys in source; gitleaks over the full history | **PASS**: 36 commits, no leaks; every uncommitted file is clean | `gitleaks git . --redact`. CI runs gitleaks first. |
| O2 | The LLM process never sees keys | **PASS**: the runtime holds a URL, a token scoped to one agent and an address. Keys are decrypted only in the signer (`withAccount`). | `services/signer/test/vault.test.ts`, `services/signer/HANDOFF.md` |
| O3 | Vault encryption | **PASS**: scrypt KEK, a data key per agent, AES-256-GCM with name and address in the AAD, tamper detection, 0600 atomic writes | `vault.test.ts` (round trip, wrong password, tamper) |
| O4 | `/sign-tx` allowlists; raw-hash signing only for Kernel owners | **PASS**: guardian gets the breaker trips; ops gets `handleOps` and escrow fund/release/refund, with value, gas and gas-price caps. Others get `not-kernel-owner`. | `txsign.test.ts` (10), `app.test.ts` raw-hash owner-only |
| O5 | Rate limits on public routes | **PASS***: sandbox, setup and policy are limited per IP and globally (no global cap on policy); facilitator per payer and globally. **QM-03 (Medium) FIXED:** the gateway now takes the client address `QM_GATEWAY_TRUSTED_HOPS` entries from the right of `X-Forwarded-For` (2 behind Railway + the edge, set by the supervisor), so a client-supplied entry is never used (`services/gateway/test/clientip.test.ts`). The policy assistant still has no global cap; per-IP limit 30/h. |
| O6 | Payment-parameter provenance | **PASS**: payee, amount and asset come only from x402 `PaymentRequired` plus ERC-8004; the tools take no payee, price or asset; vendor bodies go only to the extractor | `services/agents/test/tools.test.ts`; red-team 01/02 on Aevum |
| O7 | Facilitator idempotency and replay | **PASS**: keyed by the EIP-3009 nonce or the leaf hash; in-flight dedupe; reconciliation with `authorizationState` and the receipt before any resend | G2 replay on Aevum (relayer nonce unchanged); `reconcile.fork.test.ts`; red-team 05, 08, 09 |
| O8 | erc7710 leaf binds the payee | **PASS*** / **OPEN (lead)**, QM-04: the leaf doesn't pin `payTo`, so a facilitator could redirect a payment to another *verified* payee for the same amount. **Fix:** an `AllowedCalldataEnforcer` caveat on the leaf (stock framework enforcer; it needs a deploy) plus an SDK change in `packages/x402-aevum/src/client.ts`. | THREAT_MODEL §4 |
| O9 | CORS | **PASS**: the edge strips upstream ACAO and allows only `QM_CORS_ORIGINS`. Images CI asserts that a foreign origin gets no ACAO. The gateway's own default `*` is never exposed directly. | `deploy/supervisor.mjs` proxy; `.github/workflows/images.yml` smoke |
| O10 | Admin-token handling | **PASS**: ≥ 24 characters, compared using sha256 and `timingSafeEqual`; admin routes are off when no token is set; the console keeps it in sessionStorage and never in the bundle | `services/gateway/src/app.ts` `admin`; `apps/console/src/lib/api.ts` |
| O11 | SSRF in the console x402 proxy | **PASS** (fixed in this pass): allowlist by origin (`QM_PROXY_ALLOW`, loopback only outside production), http(s) only, POST only to `/verify`, 128 KB body, 60 s timeout. **New:** `redirect: "manual"`, so an allowlisted origin can't bounce the relay to another host. | `apps/console/src/app/api/x402-proxy/route.ts` |
| O12 | Secrets in images, uploads and logs | **PASS**: `.dockerignore`, `.railwayignore` and `.vercelignore` exclude `.env*`, `.secrets`, keystores, `*.pw`, vaults, SQLite and `deploy/secrets`. Images CI scans the built image. The supervisor decodes `QM_FILE_*_B64` to 0400 files and strips them from child environments. No code logs tokens or keys (grep). | `deploy/HANDOFF.md` "What I verified" |
| O13 | Dependency audit (`pnpm audit --prod`) | **PASS*** / **OPEN (lead)**: 17 advisories. 16 are only in `spikes/` (S6 ponder, S1 zerodev), which are never deployed. **1 critical: `cross-spawn <7.1.0` (GHSA-ghv9-86vm-4v8m) via `packages/mcp > @modelcontextprotocol/sdk`.** Our MCP server doesn't spawn processes through it (it's the SDK's stdio *client* path), but the package is published to npm. **Fix:** a root `pnpm.overrides` entry `"cross-spawn": ">=7.1.0"` plus a lockfile refresh before `npm publish`. | `pnpm audit --prod` **Decision (lead, 2026-12-01):** not reachable in shipped code: only the SDK's MCP *client* stdio launcher (`client/stdio.js`) imports cross-spawn; our server never does (only a test uses the client). The patched 7.1.x was published 2026-11-28, under our two-week rule for new versions, so the override (`cross-spawn: ">=7.1.0"` in pnpm-workspace.yaml) waits until it has aged or until the npm publish, whichever comes first. |
| O14 | Public read routes | **PASS***: `GET /api/approvals`, tree, receipts and alerts are public by design (a demo org's transparency); no secrets, and alerts pass through the watchtower admin token server-side | gateway HANDOFF route table |
| O15 | Watchtower response to a stolen key | **OPEN (lead, recommendation)**: the live action quarantines the leaf's delegator, which a malicious key holder can bypass inside its cap (QM-02). For sandbox sessions, also trip the issuer→visitor link (`QM_WATCHTOWER_ACTION=trip-delegation` aimed at the parent link, which needs a small watchtower change: walk the chain to the link whose delegate is the offender). | THREAT_MODEL §1 |

## Result

**G5 security checklist: PASS with open items. Nothing Critical or High is open in our code.**
- C3 passed: I1–I7 hold at 100,000 runs × depth 64.
- These items need the lead:
  - O13: the cross-spawn override before the npm publish.
  - QM-04: the payee binding on the leaf (needs a deploy). Acceptable to leave documented for the hackathon.
  - QM-01: the escrow redeploy. Documented; the recommendation is not to redeploy.
  - O15: the watchtower action. Recommendation only.
