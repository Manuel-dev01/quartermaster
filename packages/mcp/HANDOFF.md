# @quartermaster/mcp: handoff (final, 2026-11-20)

The MCP server (PLAN §7.3 item 12) is complete:
- six tools, stdio and Streamable HTTP transports, a cast signer or the remote signer, and dry-run mode;
- per-session spend, delegation and rate limits;
- untrusted vendor content fenced, or routed through the quarantined extractor (opt-in);
- `hire_agent` wired to the CFO approval queue.

Nothing has been committed, pushed or broadcast to Aevum, and ports 8402 and 4100 were never touched. User docs and setup snippets are in `README.md`.

## Tools
| Tool | Behaviour |
|---|---|
| `get_budget` | SDK `getBudget` along the chain: remaining amount (the smallest cap left), earliest expiry, blocked reason, per-link state, `describeDelegation` caveats. Session block: spent and limit, delegated and limit, dry-run, how vendor bodies are handled. |
| `list_vendors` | The vendors catalog plus `checkPayeeAgent` per card: `verified`, `affordable`, `callableByThisAgent`. Vendor text is clipped to one line and labelled as vendor-supplied. |
| `pay_x402(url, purpose)` | SDK `payX402` with the new `pendingRetries` / `pendingDelayMs`, sized from `limits.payTimeoutMs` (45 s by default, so it answers inside the client's 60 s timeout). Payment parameters come only from PaymentRequired and ERC-8004. Limits: `maxAmount = min(maxPerPayment, session left)`, an `allowedOrigins` gate, and payments serialised per session. A still-pending settlement counts against the cap and is never re-signed. The body is returned fenced, or as the extractor's report. |
| `delegate_budget(to, cap, expiry)` | SDK `redelegate`. Refused for: a blocked chain; a cap wider than what's left; an expiry later than the agent's own; self; a loop; an address not in `allowedDelegates`; going over **`limits.sessionDelegationCap`** (new). Writes the child's chain file. |
| `hire_agent(agentId, allowance, fee, task)` | Checks, in order: `hire` config present, escrow deployed, `hireable`/`maxAllowance`/`maxFee`, the budget (allowance ≤ remaining), the session delegation cap. SDK `newEngagementTerms` sets the payee to the provider's registered, verified ERC-8004 wallet, with buyer = treasury (realm), validator from config, and a request hash bound to `task`. It signs the expense allowance (`redelegate` to the provider's registry wallet, expiring at min(own expiry, engagement deadline)) and enqueues an `escrow` request in the agents runtime's **ApprovalStore**. Returns the `approvalId` and status `pending_approval`. **It never funds the escrow.** Dry-run neither signs nor queues anything. |
| `report(status, summary)` | Session ledger plus remaining chain budget; appends JSONL. |

## Changes this round (from the lead's decisions)
1. **hire_agent** is real. The queue's default DB is `QM_APPROVALS_DB`, else `services/agents/data/approvals-<chain>.sqlite`, the same file `pnpm --filter @quartermaster/agents approvals list|show|approve|reject` uses.
   - The store is imported by URL from `services/agents/src/approvals/store.ts` (`src/external.ts`). Its `termsToJson` shape is restated locally, so tsc doesn't pull in the services code.
   - The allowance is signed first; the request is then enqueued; the chain file is written only after a successful enqueue.
2. **Per-session delegation cap**: `limits.sessionDelegationCap` (default 0.10 tUSD8) covers delegate_budget plus hire allowances. It's checked after the on-chain budget checks, so the more basic reason is reported first.
3. **Extractor**: `extractor: { enabled: false, apiKeyEnv: "DEEPSEEK_API_KEY" }`, off by default.
   - When enabled with a key, bodies go through `services/agents/src/llm/extractor.ts` (`createDeepSeekClient` + `extract`), loaded lazily. The client sees only the structured report; the raw body is withheld.
   - If the extractor fails, the body is fenced instead, with a note.
   - Enabled without a key: a startup note, and bodies stay fenced.
4. **SDK pending options**: the earlier background-race workaround is removed in favour of `pendingRetries` / `pendingDelayMs`.
5. **Remote signer** (services/signer landed in 1a10956): it's now a workspace dependency.
   - Config: `{kind:"remote", url, agent, tokenEnv | tokenFile, module: "@quartermaster/signer/client", registerChain: true}`.
   - It calls `remoteSigner(url, token, agent)`; the signature is positional.
   - At startup it registers the chain with the signer, root first, as the signer's handoff requires.
6. `scripts/fork-subagent.ts` configs now include `hire` (validator = qm-guardian), `sessionDelegationCap` and `extractor` (off).

## Tests (all green 2026-11-20; fork stack 14 restarted after bfc37ea)
- `pnpm --filter @quartermaster/mcp test`: **37/37** unit tests (in-memory MCP client and transport, fake chain, fake x402 vendor, fake remote-signer module). New this round:
  - **hire_agent**: queues an escrow request readable by the real ApprovalStore (payee = registry wallet, buyer = treasury, validator, amounts), signs the allowance link, and funds nothing; refusals (unverified provider, over budget or session cap, fee over max, no config); dry-run.
  - **Delegation cap.**
  - **Extractor**: routed, with the raw attacker address never reaching the client; failure falls back to the fence.
  - **Pending settlement**: bounded retries with the identical payment, counted, not re-signed.
  - **Remote signer**: positional args, token file, root-first registration, plain-language failures, client module resolves.
- `QM_RPC_URL=http://127.0.0.1:8574 QM_VENDORS_URL=http://127.0.0.1:4114 pnpm --filter @quartermaster/mcp test:fork`: **8/8** on the fork.
  - list_vendors: verified set read from ERC-8004.
  - pay WebResearch 0.008, receipt success, budget 0.05 → 0.042.
  - ShadyData refused.
  - wider delegation refused, narrower accepted.
  - **New:** a sub-agent (qm-agent-translator) pays from the chain file `delegate_budget` wrote. That's a 4-link redemption (leaf → translator → research → growth → treasury) and needs the 64 KB header fix.
  - **New:** hire_agent on the fork queues for the CFO, with EngagementEscrow `totalHeld` unchanged.
  - A stdio subprocess (`main.ts`) pays MarketData 0.01.
  - Streamable HTTP subprocess in dry-run.
- `tsc --noEmit` is clean. The fork is disposable, so tx hashes aren't recorded; the tests print them as `[mcp fork] … tx`.

## For the lead
- **NOTICE.md** entries, for `packages/mcp` (licenses read from each package.json in node_modules):
  - Direct: `@modelcontextprotocol/sdk` **1.32.2**, MIT (published 2026-10-23).
  - Transitive via the MCP SDK:
    - ajv 8.20.0, ajv-formats 3.0.1, cors 2.8.6, hono 4.13.19, jose 6.2.18, express 5.3.0, raw-body 3.0.2, cross-spawn 7.0.6, eventsource 3.0.7, content-type 1.0.5, pkce-challenge 5.0.1, @hono/node-server 2.1.9, eventsource-parser 3.1.1, express-rate-limit 8.7.5: all MIT.
    - json-schema-typed 8.0.2: BSD-2-Clause.
    - zod-to-json-schema 3.25.2: ISC.
  - Dev: tsx 4.23.15, MIT. Other deps (viem 2.57.12, zod 4.6.7) are already in use elsewhere.
- **pnpm-lock.yaml**: the MCP SDK lock entries were already committed in 1a10956. This round's `pnpm add @quartermaster/signer@workspace:*` updated `packages/mcp/package.json` and the lockfile again.
- **Cross-package imports**: `src/external.ts` loads `services/agents/src/approvals/store.ts` and `llm/{deepseek,extractor}.ts` by URL at runtime. This is the same relative-import pattern `redteam.ts` uses. If you'd rather have a package boundary, export them from `@quartermaster/agents` (for example `./approvals` and `./llm`) and I'll switch the imports.
- **Nothing to broadcast.** When you want a live check, a Claude Code session against the fork is one command: `pnpm --filter @quartermaster/mcp fork:subagent -- --rpc … --vendors …`, then the printed `claude mcp add` line. PLAN item 12 says "Tested in Claude Desktop and Claude Code". I couldn't do that inside this session.

## Open questions
- **Who funds an approved MCP hire?** `hire_agent` stops at the queue, as decided. In the agents runtime, `hiring.ts` calls `fund()` itself right after approval. For a request filed over MCP, someone has to submit `escrowCalls.fund(terms, funding)` after the CFO approves. Anyone may submit it, and it's idempotent through `engagementState`. Options: the approvals CLI, the console, or a small MCP `hire_status(approvalId)` tool that reports the state and leaves funding to the operator. It isn't built.
- **Allowance recipient**: it goes to the provider's **registered ERC-8004 wallet** (a typed source). The agents runtime instead delegates to the provider's agent key (qm-agent-translator), which differs from its payout wallet. If external providers sign with a different key, we need a typed source for it, such as an agent-card field confirmed against the registry. The model must not supply it.
- **Allowance before approval**: the allowance is signed when the request is filed, not after funding. It's bounded by the session delegation cap, the agent's budget and the engagement deadline. If you'd rather issue it only after funding, it moves with the funding step above.
