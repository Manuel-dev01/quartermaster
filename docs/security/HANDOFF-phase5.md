# Phase 5 security pass: status (RESUMED 2026-12-01 15:15 UTC)

Owner: security agent. Scope: contracts/ (Slither, deep invariants, Shanghai check), off-chain review, THREAT_MODEL.md,
docs/security/CHECKLIST.md. Nothing committed, pushed, deployed or broadcast. No .env/.secrets read.

## Done
- `contracts/foundry.toml`: added `[profile.deep]` (invariant runs 100,000, depth 64, fail_on_revert false; fuzz 10,000).
  Inherits default, so bytecode/CREATE2 addresses are unchanged. CI untouched.
- Default invariant suite (256 runs): 7/7 green, 61 s.
- Slither 0.11.6 re-run (`slither . --foundry-ignore-compile --filter-paths "lib/|test/|script/|node_modules/|src/Checkout|src/mocks" --exclude-informational --exclude-optimization`):
  6 results, all already accepted in Phase 1 (incorrect-equality `updatedAt == 0`; unused-return ×2 on `decodeSingle`;
  timestamp ×3). Med/high only: 3 (same). Phase 1's `getValidationStatus` unused-return is gone (escrow fix uses every field).
  Informational: naming-convention only. Slither crashes on the ERC-8004 profile (`OZProxy.ERC1967Proxy not found`,
  import-alias parsing): upstream code, record as "not analysable by Slither 0.11.6".
  WARNING: crytic-compile runs `forge clean`, which deletes out/erc8004. Always pass `--foundry-ignore-compile`
  after `forge build --build-info`. I rebuilt out/erc8004 afterwards (`FOUNDRY_PROFILE=erc8004 forge build`).

## Findings so far
- **QM-01 (Medium, contract, FIXED in source, needs redeploy to take effect):** `EngagementEscrow.refund` allowed anyone to
  refund *passed* work once the deadline passed, racing the provider's `release`. Fix: `refund` reverts `NotRefundable`
  when the agreed validator answered ≥ minResponse. Tests: `test/unit/SecurityPhase5.t.sol`
  `test_QM01_passedWorkIsNeverRefundable_evenAfterDeadline`, `testFuzz_QM01_refundRule` (both pass).
  Live escrow `0x96A44Cc7…12fb5` keeps the old behaviour; practical risk low because `services/agents/src/agents/hiring.ts`
  releases right after validation. Recommendation: document, don't redeploy (or redeploy via DeployERC8004 CREATE2 → new
  address + update deployments/agents/gateway config). Edge: if tUSD8 blacklists the payee, passed funds are stuck.
- **QM-02 (Low, design, documented):** `quarantineAgent(X)` only bites through breaker caveats on links X delegated. A
  compromised key can sign its own breaker-less redelegation and keep paying (still capped by the root and payee-verified).
  Tripping/disabling the honest parent link stops it. Test `test_QM02_compromisedKey_quarantineBypassed_tripParentLinkStops`
  (just fixed a prank-ordering bug in it; RE-RUN to confirm). Same applies to sandbox visitors: watchtower's live action
  quarantines the visitor key, which a malicious visitor can bypass inside its 0.05 tUSD8 session cap. Recommend
  `QM_WATCHTOWER_ACTION=trip-delegation` (trip the issuer→visitor link) or both actions.
- `test_adminPause_onlyStops` passes (DelegationManager owner pause = stop only).
- Unit run: 36/37 before the QM-02 test fix.

## Deep invariant run (100k)
Started 11:30:54 UTC, killed at the pause ~11:48 UTC (≈17 min). No campaign had finished; no failures reported.
Estimate from the 256-run timing: ~4 h wall on 8 cores for all 6 campaigns. NOTE: it ran on the pre-QM-01 escrow.
Re-run (machine otherwise idle):
`cd contracts && FOUNDRY_PROFILE=deep forge test --match-path "test/invariant/*" -vv`

## Next steps
1. `cd contracts && forge test --match-path test/unit/SecurityPhase5.t.sol` (confirm QM-02 test), then full `forge test --no-match-path 'test/fork/*'`.
2. Shanghai check: `forge build && node tools/check-shanghai.mjs contracts/out --include lib/delegation-framework/src/ --include lib/erc-8004-contracts/contracts/ --include node_modules/@openzeppelin/` (+ out/erc8004 line from ci.yml).
3. Deep invariant run (above); record per-invariant results.
4. Write docs/security/slither-phase5.md (results above + QM-01/QM-02).
5. Off-chain review (not started): console `apps/console/src/app/api/x402-proxy/route.ts` SSRF (QM_PROXY_ALLOW), gateway
   CORS default `*` (QM_GATEWAY_CORS_ORIGINS) and XFF client-IP handling, public `GET /api/approvals`, rate limits on
   sandbox/setup/policy/facilitator/vendors, facilitator idempotency, signer /sign-tx allowlists (ops preset allows
   `handleOps` + escrow fund/release/refund), Dockerfile/.dockerignore/.railwayignore/.vercelignore, supervisor secret
   handling, `pnpm audit --prod`, `gitleaks detect` over full history.
6. Admin powers for THREAT_MODEL: DelegationManager, VerifiedPayeeRegistry and ERC-8004 owners are all qm-ops
   `0xa476C499…BD7` (hot keystore); ERC-8004 registries are UUPS-upgradeable (owner can change `getAgentWallet`, hence
   payee verification); VerifiedPayeeRegistry owner picks reviewers (trusted curator); BreakerRegistry has no owner.
7. Write THREAT_MODEL.md (repo root) and docs/security/CHECKLIST.md.

Don't edit: README.md, docs/ outside docs/security/, services/soak, services/vendors/src/catalog.ts, deploy/supervisor.mjs.

## Resume log (15:15 UTC onward)
- QM-02 test fixed; unit 37/37; full local suite `forge test --no-match-path 'test/fork/*'` **66/66**.
- Shanghai check: contracts/out 78 blobs / 64 files clean; contracts/out/erc8004 36 blobs / 38 files clean.
- Deep run #2 started 15:17:49 UTC (post-QM-01 code), log in the agent scratchpad; ~4 h expected.
- gitleaks: full history (36 commits) no leaks; every uncommitted changed/new file no leaks.
  (`gitleaks dir .` reports 1710 hits, all in git-ignored node_modules/.secrets/deploy/.run state: not shipped.)
- pnpm audit --prod: 17 advisories. 16 are only in spikes (S6 ponder, S1 zerodev), never deployed. 1 critical
  **cross-spawn <7.1.0 (GHSA-ghv9-86vm-4v8m) via packages/mcp > @modelcontextprotocol/sdk**: needs a pnpm override
  `cross-spawn >=7.1.0` (lead: touches root package.json + lockfile, which other agents are editing).
- Console x402 proxy: FIXED `redirect: "manual"` (an allowlisted origin could otherwise 3xx the relay elsewhere).
- QM-03 (Medium, off-chain): gateway takes the FIRST X-Forwarded-For hop; client-controlled behind Railway + edge, so
  per-IP limits (sandbox 5/h, setup 5/h, policy 30/h) are spoofable. Global caps bound sandbox/setup; policy preview has no
  global cap (DeepSeek spend). Not changed (deploy behaviour, needs live header check): see THREAT_MODEL/CHECKLIST.
- QM-04 (Low-Med, design): erc7710 payment leaf binds amount + facilitator, not payTo. Whoever holds the header before
  settlement (the facilitator itself, the relay) can settle to a different *verified* payee for the same amount.

## Written (15:50 UTC)
- docs/security/slither-phase5.md, THREAT_MODEL.md (repo root), docs/security/CHECKLIST.md: done.
- Only remaining item: deep run #2 result → fill CHECKLIST C3 and slither-phase5.md "Other contract checks" row.
  If cut off: re-run `cd contracts && FOUNDRY_PROFILE=deep forge test --match-path "test/invariant/*"` (~4 h, 8 cores).

## Ownership handover applied (coordinator update)
- THREAT_MODEL §8, §9 and §10, CHECKLIST C7 and the slither-phase5 info row now say: DM, VerifiedPayeeRegistry and the 3
  ERC-8004 proxies are owned by the treasury Kernel 0xC193…5A68 (CFO UserOp); qm-ops holds no admin role. Tx hashes come
  from the coordinator and docs/EVIDENCE.md. Agent-card URIs are noted as metadata only.
- Still waiting: deep run #2 → CHECKLIST C3.
