# MCP server: tools reference

`@quartermaster/mcp` gives any MCP client (Claude Code, Claude Desktop, or your own agent) **one delegated tUSD8
budget** on Aevum. The tools are the same ones Quartermaster's own agents use, scoped to the connected agent's ERC-7710
delegation chain. The agent can see what it may spend, pay verified x402 vendors, hand narrower slices to sub-agents
and ask the CFO to approve a hire. It can't exceed a cap, pay an unverified payee, take a payee or amount from anything
it read, or see a private key.

Code: [`packages/mcp/src/server.ts`](../../packages/mcp/src/server.ts) (tool definitions),
[`tools.ts`](../../packages/mcp/src/tools.ts). Setup in Claude Code / Claude Desktop and the full config:
[`packages/mcp/README.md`](../../packages/mcp/README.md).

Transports: **stdio** and **Streamable HTTP** (`--http --port 8790`, endpoint `/mcp`, health `/health`). Dry-run mode
(`--dry-run`) answers every tool without signing or queueing anything.

## Tools

| Tool | Inputs | Read-only? | What it does |
|---|---|---|---|
| `get_budget` | none | yes | Remaining tUSD8 along the whole chain (the smallest cap left on any link), the earliest expiry, the blocked reason if any (revoked, expired, frozen, quarantined, used up), every caveat in plain English, and this session's limits |
| `list_vendors` | none | yes | The vendors catalog; each vendor's payout wallet checked against the ERC-8004 registry and the verified-payee set (`verified`, `affordable`, `callableByThisAgent`) |
| `pay_x402` | `url`, `purpose` | no | Fetches the resource and pays its x402 challenge from the budget (`exact` / `erc7710` through the Quartermaster facilitator) |
| `delegate_budget` | `to`, `cap`, `expiry` | no | Signs a narrower sub-delegation (free, instant) and writes a chain file the sub-agent can load |
| `hire_agent` | `agentId`, `allowance`, `fee`, `task` | no | Signs an expense allowance to the provider's registered wallet and files the escrowed fee in the CFO's approval queue. **Never funds the escrow** |
| `report` | `status`, `summary` | no | Records the agent's report with this session's payments, delegations and remaining budget (appended to a JSONL file) |

### Inputs
| Tool | Field | Format |
|---|---|---|
| `pay_x402` | `url` | Full http(s) URL, ≤ 2,000 chars, and its origin must be in `allowedOrigins` (default: the vendors service only) |
| | `purpose` | One line, ≤ 120 chars; hashed into the payment's purpose tag (`PurposeTagEnforcer`) |
| `delegate_budget` | `to` | `0x` address (optionally restricted by `allowedDelegates`) |
| | `cap` | tUSD8 as a decimal string, e.g. `"0.05"` |
| | `expiry` | A duration (`"30m"`, `"2h"`, `"1d"`) or an ISO-8601 time |
| `hire_agent` | `agentId` | Decimal ERC-8004 agent id, e.g. `"3"` |
| | `allowance`, `fee` | tUSD8 decimal strings (`"0"` for no allowance) |
| | `task` | ≤ 1,000 chars; hashed into the validation request the fee is released against |
| `report` | `status` | `done`, `partial`, `blocked` or `failed` |
| | `summary` | ≤ 4,000 chars |

Note what `pay_x402` does **not** take: a payee, an amount or a token. Those come only from the vendor's x402
`PaymentRequired` and the ERC-8004 registry, and the SDK checks them before signing.

### Output
Every result starts with a plain-language summary, then a `Details (JSON)` block. `pay_x402` adds the vendor's content
as a third block: fenced as `UNTRUSTED_VENDOR_DATA` (the vendor can't close the fence early; addresses, override
wording, payment requests and requests for secrecy are flagged), or, with the extractor enabled, only the quarantined
extractor's structured report. Payment progress arrives as MCP progress notifications: signed → submitted → sequenced
→ verified.

Example `pay_x402` refusal (an injected payee never gets this far; this is the budget check):
```
Not paid: The price (0.03 tUSD8) is more than the budget left (0.02 tUSD8). Nothing was signed.
Details (JSON):
{ "paid": false, "url": "…", "stage": "policy", "stages": [ … ] }
```
A payment still pending at the facilitator answers "The payment of 0.01 tUSD8 was submitted but hasn't confirmed yet
(tx 0x…). Don't pay for this again: …" with `"paid": "pending"`.

## Refusals
| Tool | Refused when |
|---|---|
| `pay_x402` | Origin not allowed; payee not the verified ERC-8004 wallet; price above `maxPerPayment` or the session's spend left; chain blocked or budget too small; another payment of this session in flight |
| `delegate_budget` | Chain blocked; cap wider than what's left; expiry later than the agent's own; delegating to itself or back up the chain; delegate not in `allowedDelegates`; over `sessionDelegationCap` |
| `hire_agent` | No `hire` config; no escrow deployed; agent not in `hireable`; allowance or fee over `maxAllowance` / `maxFee`; provider not verified; allowance over the budget or the session's delegation cap |

The chain enforces the same rules again on chain, so a bug here can't overspend.

## Configuration
Pass `--config <file>` (or `QM_MCP_CONFIG`). The key fields:

| Key | Meaning |
|---|---|
| `rpcUrl`, `deploymentsFile`, `vendorsUrl` | Chain, addresses, vendors catalog |
| `chainFile` | The agent's chain, leaf first (`Delegation[]` or `{ chain, realm }`) |
| `signer` | `{ kind: "cast", name: "qm-agent-research", repo }` or `{ kind: "remote", url, agent, tokenFile \| tokenEnv, registerChain }` (the isolated signer service). The MCP process never holds a key |
| `limits` | `sessionSpendCap` (0.10), `maxPerPayment` (0.05), `sessionDelegationCap` (0.10), `callsPerMinute` (60), `paymentsPerMinute` (10), `maxBodyChars` (4,000), `payTimeoutMs` (45,000) |
| `payeePolicy` | `{ minScore: 70, minCount: 1, maxAge: 0 }` |
| `hire` | `validator`, `deadlineHours`, `minResponse`, `maxAllowance`, `maxFee`, `hireable`, `approvalsDb` |
| `extractor` | `{ enabled: false, apiKeyEnv: "DEEPSEEK_API_KEY" }`: route vendor bodies through the quarantined extractor |
| `http` | `host`, `port`, `tokenEnv` (required for a non-loopback host), `maxSessions` |

Over HTTP each MCP session gets its own spend, delegation and rate limits. A pending settlement counts against the
spend cap and is never re-signed; only the identical payment is resent, which the facilitator treats idempotently.

## Try it on a fork
```bash
bash scripts/fork-stack.sh up 14
pnpm --filter @quartermaster/mcp fork:subagent -- --rpc http://127.0.0.1:8574 --vendors http://127.0.0.1:4114
# prints a `claude mcp add …` line for a research agent with a fresh 2-link chain
```

## Tests
`pnpm --filter @quartermaster/mcp test`: 37 unit tests (in-memory MCP client, fake chain and vendor). `test:fork`: 8
tests on an Aevum fork, including a 4-link sub-agent payment and `hire_agent` leaving the escrow untouched
([handoff](../../packages/mcp/HANDOFF.md#tests-all-green-2026-11-20-fork-stack-14-restarted-after-bfc37ea)).

## Known gaps
- A hire approved by the CFO is funded by the gateway's sweep (within ~10 s) when the gateway runs against the same
  approvals database; there's no MCP tool to check a hire's status yet.
- The expense allowance goes to the provider's registered ERC-8004 wallet, which may differ from the key the provider
  signs with.
- PLAN §7.3 asks for a hand test in Claude Desktop and Claude Code; the automated stdio and HTTP subprocess tests pass,
  but a recorded manual session isn't in the evidence yet.
