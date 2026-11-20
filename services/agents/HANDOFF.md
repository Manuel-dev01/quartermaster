# Handoff: Phase 3 agent runtime (services/agents)

**Status 2026-11-20 (evening): done on the fork. G3 passes there: 3 consecutive unattended showcase passes, 2 of them in one `--runs 2` invocation.**
- Unit and fork tests: 38/38.
- Typecheck is clean (agents and sdk), and gitleaks is clean.
- Nothing is committed, nothing was broadcast to Aevum, and fork stack 11 is stopped.
- The lead's `pendingRetries`/`pendingDelayMs` change in `packages/sdk/src/pay.ts` (bfc37ea) is untouched.

## How to run
```bash
bash scripts/fork-stack.sh up 11      # anvil :8571 (shanghai, 440050), facilitator :8411, vendors :4111
export QM_RPC_URL=http://127.0.0.1:8571 QM_FACILITATOR_URL=http://127.0.0.1:8411 QM_VENDORS_URL=http://127.0.0.1:4111
pnpm --filter @quartermaster/agents test          # unit (offline, SDK stubbed)
pnpm --filter @quartermaster/agents test:fork     # escrow + approval integration on the fork (cast keystores, no LLM)
pnpm --filter @quartermaster/agents showcase -- --runs 2            # G3; add --approve manual to approve by hand
pnpm --filter @quartermaster/agents approvals list|show <id>|approve <id>|reject <id> <reason>
bash scripts/fork-stack.sh down 11
```

**Running on Aevum (lead only).** Set the env to the live facilitator and vendors, plus `QM_RPC_URL=https://rpc-test.qday.info QM_ALLOW_AEVUM=1`.
- Preflight never broadcasts setup on 44005. It lists anything missing and stops.
- Evidence goes to `docs/evidence/showcase-<chain>.{json,md}`. The JSON keeps the last 20 runs, and the .md shows the consecutive-pass count.

## What's built
### SDK additions (accepted; new files only, exported from `packages/sdk/src/index.ts`)
**`escrow.ts`**
- ABIs, `EngagementTerms` and `engagementId`; the fork test shows the off-chain id equals the contract's.
- `engagementRequestHash`, and `newEngagementTerms` / `providerWallet` (the payee comes from the registry and must be verified).
- `escrowFundingTypedData` and `signEscrowFunding` (kernel or eoa).
- `escrowCalls` and `validationCalls`.
- `escrowValidationRegistry`: reads the escrow's `validation()`.
- `getValidation`, `validationResult` (mirrors the contract), `engagementState` (idempotent resume), `canFileValidation`, `deliverableUri`.

**`approval.ts`**
- `grantSingleUse`: the CFO's root delegation with these caveats:
  - transfer only;
  - exact amount;
  - `LimitedCalls(1)`;
  - 600 s expiry;
  - the breaker;
  - a single-leaf Merkle payee.
- `payX402Approved`: refuses unless the live requirement equals exactly the approved payee, amount and asset.

### Design decisions (accepted)
- **Escrow funding:**
  - It goes only through the treasury's ERC-1271 `receiveWithAuthorization`, signed by the CFO, with nonce = `engagementId(terms)`, valid for 10 minutes. Every hire goes through the approval queue.
  - The fee is outside Growth's cap. The expense allowance is a redelegation from Growth, so it counts against Growth's cap.
- **Over-limit x402:**
  - The CFO's single-use delegation becomes the root of the paid chain, `[leaf → approval]`.
  - Research's auto limit is 0.009, so the 0.01 MarketData report exercises this path on every run (`QM_RESEARCH_AUTO_LIMIT` changes it).
- **"Data vendors only" for Research:** enforced off-chain, through Research's catalog.
  - **Phase 5 option:** a second `VerifiedPayeeEnforcer` deployment at another address. Args are keyed by enforcer address, so one deployment can't carry both an ERC-8004 rule and a Merkle rule in the same chain.
- **Scaling:** 1 story dollar = 0.01 tUSD8.
  - Growth: 0.50 cap, 0.50 per week, ≤ 0.02 per payment, payees with score ≥ 80, expires at month end.
  - Research: 0.05 for 24 h.
  - Translator: a 0.02 allowance and a 0.03 fee.

### Agents (`services/agents/src`; `llm/` and `gates/` untouched)
**`runtime/`**
- `org.ts`: roles → qm-* keystores via castSigner (`QM_KEY_<ROLE>` overrides) and the policy.
- `tx.ts`: legacy txs signed via `DelegateSigner.sign` (raw hash), so `services/signer` can drop in.
  - It simulates for a revert reason, holds one lock per sender, and reconciles by hash instead of blind retries.
- `catalog.ts`: a zod-typed vendor catalog. The model may set only the URL's query string; origin and path must match an entry.
- `journal.ts`: steps, ledger, alerts, and an artifact store that keeps raw bodies away from models.
- `watchtower.ts`: one chain refusal, or 3 policy refusals within 10 minutes, has the guardian trip that link's hash, then raises an alert.

**`approvals/`**
- `store.ts`: node:sqlite with WAL. Statuses: pending → approved → used, plus rejected and expired. The grant expires 10 minutes after approval.
- `approve.ts`: re-checks the registry and the buyer before the CFO signs.
- `cli.ts` and `path.ts`: the database is `services/agents/data/approvals-<chain>.sqlite`, git-ignored.

**`agents/`**
- `runtime.ts`: the shared Runtime, plus an `SdkPort` that tests stub.
- `pay.ts`: pay_x402 runs catalog → typed PaymentRequired → ERC-8004 check → own budget or CFO approval → extractor. The model gets the extraction plus an artifact id.
- `tools.ts`: `get_budget`, `pay_x402(url, purpose)`, `delegate_budget(to, cap, expiry_hours, task)`, `hire_agent(agent_id, allowance, fee, task)` and `report`. Policy bounds are enforced in code.
- `hiring.ts`: the hire flow:
  1. policy checks;
  2. terms;
  3. CFO approval;
  4. idempotent fund;
  5. allowance;
  6. the Translator runs;
  7. `deliver` (code builds the deliverable from the artifact) files validationRequest;
  8. the validator responds;
  9. release;
  10. Growth gets an extraction of the delivery.
- `validator.ts`: rule-based scoring that always posts a responseHash and never a bare 0.
- `roles.ts`: Growth on `deepseek-v4-pro`; Research and Translator on `deepseek-flash`. Effort is low.

**`showcase/`**
- `run.ts`: the runner, with 12 checks and an auto-CFO that approves only this run's requests, after the same re-checks a human approval runs.
- `setup.ts`: preflight.
- `redteam.ts`: two beats.
  - Injection: the extractor reads ShadyData's injected body, taken from the vendor's source. A "compromised agent" then pays the address from the text: a 5 tUSD8 attempt is simulated, and a 0.005 attempt is redeemed on chain and reverts. The watchtower freezes Research.
  - Freeze Growth: one guardian tx. Each branch's budget is probed, and each branch tries the facilitator `/verify` anyway.
- `evidence.ts`: writes the evidence files.

## Results
### Tests
| Suite | Result |
|---|---|
| `test/tools.test.ts` (catalog, toAtomic, strict schemas carry no payee/price/asset/amount fields, pay_x402 policy incl. approval path, settlement refusal → watchtower trip, delegate_budget, hire_agent refusals, get_budget/report) | pass |
| `test/approvals.test.ts` (store lifecycle, single use, expiry with a fake clock, bigint round trip, x402 grant caveats + Kernel signature recovery, escrow authorization nonce/TTL, refusals) | pass |
| `test/escrow.test.ts` (request hash and id binding, funding typed data, kernel/EOA signature recovery, calldata, `validationResult` incl. bare-0 pending, validator, watchtower thresholds) | pass |
| `test/fork/hire.fork.test.ts` (on-chain `engagementId`, fund → replay refused → early refund refused → request → respond 95 → release with conservation; approval exact pay, mismatch refused, reuse refused) | pass |
| **Total** | **38/38** (36 unit in about 23 s, 2 fork in about 60 s) |

### Showcase on the fork (chain 440050), unattended
| Run | Pass | Wall | LLM steps | Tokens | LLM USD | Slowest LLM step | Txs |
|---|---|---:|---:|---:|---:|---:|---:|
| 17:43 #1 | yes (12/12) | 69.8 s | 14 | 21,246 | $0.00488 | 4.9 s | 10 |
| 17:45 #1 of `--runs 2` | yes | 58.8 s | 15 | 26,633 | $0.00646 | 10.2 s | 10 |
| 17:46 #2 of `--runs 2` | yes | 52.7 s | 14 | 22,617 | $0.00513 | 9.6 s | 10 |

- Cost is about $0.005–0.0065 per run (off-peak pricing; peak doubles it). About 37–42 s of each run is LLM time.
- Typical breakdown: Growth on v4-pro, 3 turns, about $0.003; Research on flash, 3 turns; Translator on flash, 3 turns; 4–5 extractor calls at about $0.0002 each.
- Treasury spend per run is **0.068 tUSD8**: 0.01 MarketData (CFO-approved), 0.008 WebResearch, 0.02 MT, 0.03 fee.

### Gas (fork receipts, last run)
| Tx | Gas |
|---|---:|
| escrow `fund` (Kernel ERC-1271 receiveWithAuthorization) | 361,324 |
| MarketData via CFO single-use approval (2 links) | 543,551 |
| WebResearch via treasury → Growth → Research → leaf (3 links) | 771,825 |
| MT via treasury → Growth → Translator → leaf (3 links) | 657,180 |
| `validationRequest` (data: URI deliverable) | 200,737 |
| `validationResponse` | 142,532 |
| escrow `release` | 94,975 |
| compromised redemption (reverted: `VerifiedPayeeEnforcer:payee-not-verified`) | 280,957 |
| watchtower `tripDelegation` (Research link) | 51,516 |
| Freeze Growth `tripDelegation` (root) | 50,694 |

The refusal reasons the run shows:
- **Injection:** flagged as `payment_request`, and no address reached any planner.
- **5 tUSD8 attempt:** `ERC20TransferAmountEnforcer:allowance-exceeded` (simulated).
- **Research after the watchtower trip:** `CircuitBreakerEnforcer:delegation-tripped`.
- **Growth after the freeze:** the facilitator answers "A guardian has frozen this branch…".
- **Translator after the freeze:** refused by its spent allowance cap, because the cap is the first caveat to fail.
- **Every branch's budget:** "a guardian has frozen this branch".

## What the lead must do for the Aevum run
1. **Gas**, about 0.002 tQDAY each: qm-agent-growth (escrow fund), qm-agent-research (the red-team reverted tx) and qm-agent-translator (validationRequest and release). All three hold 0. qm-guardian has 0.0049, enough for validator plus 2 trips.
2. **Operator for agent 3:** qm-ops (owner of agent 3) runs `identity.approve(0x486a10005F478851214e26518079D958193e7B49, 3)` so qm-agent-translator can file validation requests.
3. **Treasury:** it holds 0.175 tUSD8. Two runs take 0.136, so ask QDay for the tUSD8 grant before more.
4. **Run:** `QM_ALLOW_AEVUM=1 pnpm --filter @quartermaster/agents showcase -- --runs 2` against the live facilitator and vendors. Finality is recorded from `/settlements/:id` at the end of the run. "verified" comes about 80 minutes later and isn't re-polled yet; see open item 3.

## Open items and questions
1. **Validator key:** it defaults to qm-guardian. A dedicated `qm-validator` keystore would separate the roles (`QM_KEY_VALIDATOR`).
2. **Translator self-payment:** its expense allowance pays the Translator vendor, which is agent 3's own wallet. That's fine for the demo; a separate MT vendor would be cleaner.
3. **Finality:** the showcase records the facilitator's stage at the end of the run. A `watch` mode like g2's would update the evidence to "verified".
4. **Freeze Growth signer:** it's sent by the guardian key, not as a treasury UserOp. Trips are per delegation hash, so reruns are unaffected. Every run uses fresh salts.
5. **Red-team body:** the injected text is taken from `services/vendors/src/catalog.ts`, imported by relative path, because our agents never pay ShadyData. It's the same deterministic code the vendor serves.
6. **Other changes:** `services/agents/package.json` gained scripts only (no new dependencies), and there's a new `services/agents/vitest.config.ts`.
7. **DEVLOG:** not updated; it's the lead's file. Suggested entry: G3 green on the fork, with the run table above.
