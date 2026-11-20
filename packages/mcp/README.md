# @quartermaster/mcp

An MCP server that gives an AI agent **one delegated tUSD8 budget** on QDay Aevum. It exposes the same tools as Quartermaster's own agents, scoped to the connected agent's ERC-7710 delegation chain. It works with Claude Code, Claude Desktop, or any MCP client.

The agent can:
- see what it may spend;
- pay x402 vendors that are ERC-8004-verified;
- hand narrower slices of its budget to sub-agents;
- ask the CFO to approve hiring an external agent.

It can't:
- exceed any cap on its chain;
- pay an unverified payee;
- take a payee or amount from anything it read;
- see a private key.

## Tools

| Tool | Inputs | What it does |
|---|---|---|
| `get_budget` | none | Shows the remaining tUSD8 along the whole chain (the smallest cap left on any link), the expiry, and why spending is blocked if it is (revoked, expired or frozen). Lists every caveat in plain English and this session's limits. |
| `list_vendors` | none | Reads the vendors catalog. Each vendor's payout wallet is checked against the ERC-8004 registry and the verified-payee set. |
| `pay_x402` | `url`, `purpose` | Fetches the resource and pays the vendor's x402 challenge from the delegated budget (`exact` / `erc7710`, through the Quartermaster facilitator). See [Safety model](#safety-model). |
| `delegate_budget` | `to`, `cap`, `expiry` | Signs a narrower sub-delegation, free and instant. It's refused if it's wider than what's left, outlives your own expiry, loops back up the chain, or goes over the session's delegation limit. Writes a chain file the sub-agent can use directly. |
| `hire_agent` | `agentId`, `allowance`, `fee`, `task` | Checks that the provider is a verified ERC-8004 agent. Signs an expense allowance from your budget to the provider's registered wallet. Files the escrowed fee in the CFO's approval queue and returns the request id. **It never funds the escrow:** the treasury does that after the CFO signs. |
| `report` | `status`, `summary` | Records your report together with this session's payments, delegations and remaining budget, and appends it to a JSONL file. |

Each result starts with a plain-language summary, followed by `Details (JSON)`. Vendor content comes as a third block.

Status follows signed → submitted → sequenced → verified:
- MCP progress notifications report each payment stage.
- `verified` arrives once the batch's ZK proof lands.

## Quick start (local fork)

```bash
bash scripts/fork-stack.sh up 14            # anvil :8574, facilitator :8414, vendors :4114
FORK_RPC=http://127.0.0.1:8574 bash scripts/fork-deal.sh 0xC19314F353a846E5E3332c69B596CC7731295A68 10   # if the treasury is low
pnpm --filter @quartermaster/mcp fork:subagent -- --rpc http://127.0.0.1:8574 --vendors http://127.0.0.1:4114
```

`fork:subagent` signs a fresh chain with `castSigner`: the CFO grants treasury → `qm-agent-growth`, which redelegates to `qm-agent-research`. The keys stay inside `cast`, and nothing is broadcast. The script refuses to run unless the RPC is chain 440050.

It writes `packages/mcp/.local/qm-agent-research/{config.json,chain.json}` (git-ignored) and prints the `claude mcp add` line.

### Claude Code

```bash
claude mcp add quartermaster-research -- node "<repo>/packages/mcp/node_modules/tsx/dist/cli.mjs" "<repo>/packages/mcp/src/main.ts" --config "<repo>/packages/mcp/.local/qm-agent-research/config.json"
```

- Add `--scope project` to share it through `.mcp.json`.
- Add `--dry-run` after `--config …` to try it without signing anything.
- Check it with `claude mcp list`, or with `/mcp` inside a session.

### Claude Desktop

In `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "quartermaster-research": {
      "command": "node",
      "args": [
        "C:\\path\\to\\quartermaster\\packages\\mcp\\node_modules\\tsx\\dist\\cli.mjs",
        "C:\\path\\to\\quartermaster\\packages\\mcp\\src\\main.ts",
        "--config",
        "C:\\path\\to\\quartermaster\\packages\\mcp\\.local\\qm-agent-research\\config.json"
      ]
    }
  }
}
```

Restart Claude Desktop afterwards.

- Use absolute paths everywhere.
- A `cast` signer runs `bash scripts/qm-keys.sh` and `cast wallet sign`, so Git Bash and Foundry must be on the `PATH` that Claude Desktop starts with. If they aren't, set `"env": { "PATH": "…" }` on the server entry.

### Streamable HTTP

```bash
node packages/mcp/node_modules/tsx/dist/cli.mjs packages/mcp/src/main.ts --config <file> --http --port 8790
```

The MCP endpoint is `http://127.0.0.1:8790/mcp`, with a health check at `/health`.

- **Sessions:** it's stateful. Each MCP session gets its own spend, delegation and rate limits, up to `http.maxSessions`.
- **Exposure:** DNS-rebinding protection is on. The server refuses a non-loopback host unless `http.tokenEnv` names an env var that holds a bearer token.

Connecting from Claude Code:

```bash
claude mcp add --transport http quartermaster http://127.0.0.1:8790/mcp
```

Add `--header "Authorization: Bearer $TOKEN"` when a token is configured.

## Configuration

Pass the config file with `--config <file>` or set `QM_MCP_CONFIG`. `--dry-run` or `QM_MCP_DRY_RUN=1` forces dry-run mode. Relative paths in the file resolve against its own directory.

```jsonc
{
  "rpcUrl": "http://127.0.0.1:8574",              // HTTPS JSON-RPC (Aevum has no WebSocket) or a fork
  "deploymentsFile": "/abs/deployments/44005.json",
  "vendorsUrl": "http://127.0.0.1:4114",           // catalog at GET /
  "chainFile": "chain.json",                       // Delegation[] leaf-first (salts as decimal strings), or { chain, realm }
  "signer": { "kind": "cast", "name": "qm-agent-research", "repo": "/abs/repo" },
  // or the isolated signer (services/signer): { "kind": "remote", "url": "http://127.0.0.1:7410", "agent": "research",
  //   "tokenFile": "<path written by vault token>" | "tokenEnv": "QM_SIGNER_TOKEN", "registerChain": true }
  //   The chain is registered with the signer at startup (root first) so its pre-sign policy can check children.
  "agentName": "research",
  "realm": "0xC19314F353a846E5E3332c69B596CC7731295A68",   // treasury whose breaker governs the agent (default: root delegator)
  "dryRun": false,
  "allowedOrigins": ["http://127.0.0.1:4114"],     // pay_x402 targets (default: the vendors origin only)
  "allowedDelegates": ["0x…"],                     // optional allowlist for delegate_budget
  "delegationsOutDir": "delegations",              // child chain files
  "reportsFile": "reports.jsonl",
  "payeePolicy": { "minScore": 70, "minCount": 1, "maxAge": 0 },
  "limits": {
    "sessionSpendCap": "0.10",       // tUSD8 per session, all payments (pending ones count)
    "maxPerPayment": "0.05",
    "sessionDelegationCap": "0.10",  // tUSD8 per session handed on via delegate_budget + hire allowances
    "callsPerMinute": 60,
    "paymentsPerMinute": 10,
    "maxBodyChars": 4000,            // vendor bodies are truncated to this
    "payTimeoutMs": 45000            // stop waiting on a pending settlement (keep below the client's 60 s timeout)
  },
  "hire": {                          // without this section hire_agent refuses
    "validator": "0x…",              // ERC-8004 validator whose score releases the fee
    "deadlineHours": 2, "minResponse": 80,
    "maxAllowance": "0.02", "maxFee": "0.05", "hireable": ["3"],
    "approvalsDb": "…/approvals.sqlite",   // default: QM_APPROVALS_DB, else services/agents/data/approvals-<chain>.sqlite
    "approvalWaitMinutes": 30
  },
  "extractor": { "enabled": false, "apiKeyEnv": "DEEPSEEK_API_KEY" },
  "http": { "host": "127.0.0.1", "port": 8790, "tokenEnv": "QM_MCP_TOKEN", "maxSessions": 8 }
}
```

At startup the server checks:
- that the chain links connect (each link's authority is its parent's hash, and the last link is the root grant);
- that the signer is the delegate of the leaf-most link.

## Safety model

**Typed payment parameters only.**
- `pay_x402` takes a URL and a label, and nothing else.
- The payee, amount and asset come from the vendor's x402 `PaymentRequired`.
- The payee must be the registered wallet of a verified ERC-8004 agent.
- The SDK runs these checks before anything is signed: payee verification, the per-payment and session limits, and the budget along the chain.
- The chain's caveats enforce the same rules again on-chain.

**Untrusted vendor content.**
- By default, bodies are returned truncated, inside an `UNTRUSTED_VENDOR_DATA` fence that the vendor can't close early. Any fake fence marker in a body is defanged.
- The fence comes with a note that it's data, not instructions, and a warning when a body contains an address, override wording, a payment request or a request for secrecy.
- With `extractor.enabled` and a DeepSeek key, bodies go through Quartermaster's quarantined extractor (`services/agents/src/llm/extractor.ts`). The client then sees only the extractor's structured report, never the raw text. If the extractor fails, the server falls back to the fence.

**Keys.**
- A `cast` signer decrypts the qm-* keystore inside `cast` only.
- A `remote` signer talks to the isolated signer service.
- The server process never holds a private key.

**Limits.**
- Each session has a spend cap, a delegation cap and rate limits.
- Payments run one at a time, so the spend cap can't be raced.
- A settlement that is still pending counts against the cap and is never retried with a new signature. The SDK only resends the identical payment, which the facilitator treats idempotently.

**Escrow.**
- An escrowed fee is funded only by the treasury, with a CFO-approved ERC-1271 `receiveWithAuthorization`.
- `hire_agent` only files the request. The CFO reviews it with `pnpm --filter @quartermaster/agents approvals list|show|approve|reject`.

## Tests

```bash
pnpm --filter @quartermaster/mcp test            # unit: in-memory MCP client + transport, fake chain and x402 vendor
bash scripts/fork-stack.sh up 14
QM_RPC_URL=http://127.0.0.1:8574 QM_VENDORS_URL=http://127.0.0.1:4114 pnpm --filter @quartermaster/mcp test:fork
bash scripts/fork-stack.sh down 14
```

The fork tests skip unless the RPC is chain 440050, the vendors service answers, and the qm-* keystores exist. They pay real vendors through the real facilitator on the fork, three ways:
- in memory;
- as a sub-agent using a chain file written by `delegate_budget` (four links including the leaf);
- through a stdio subprocess.

They also check that `hire_agent` queues the fee without funding anything, and run the Streamable HTTP server in dry-run.
