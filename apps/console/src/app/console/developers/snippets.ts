/**
 * Connection snippets for /console/developers, adapted from packages/mcp/README.md and packages/sdk to this
 * deployment's public backend (the gateway origin from config, its vendors origin and the Aevum RPC). Neither
 * package is on npm yet, so the MCP server runs from a checkout of the repository.
 */
export const REPO_URL = "https://github.com/Manuel-dev01/quartermaster";
export const AEVUM_RPC = "https://rpc-test.qday.info";

export interface Endpoints {
  /** Gateway origin (routes under /api). */
  gateway: string;
  /** Vendors service origin, from the gateway's catalog (resource URLs). */
  vendors: string;
  /** JSON-RPC for the chain this deployment runs on. */
  rpc: string;
  chainId: number;
}

export interface Snippet {
  label: string;
  code: string;
  note?: string;
}

const CFG_DIR = "packages/mcp/.local/my-agent";

export function setupSteps(e: Endpoints): Snippet[] {
  return [
    {
      label: "1 · Get the MCP server (Node 22 and pnpm)",
      code: `git clone ${REPO_URL}.git
cd quartermaster && pnpm install`,
    },
    {
      label: `2 · Describe your agent's budget: ${CFG_DIR}/config.json`,
      code: `{
  "rpcUrl": "${e.rpc}",
  "deploymentsFile": "../../../../deployments/${e.chainId === 440050 ? 44005 : e.chainId}.json",
  "vendorsUrl": "${e.vendors}",
  "chainFile": "chain.json",
  "signer": {
    "kind": "remote",
    "url": "http://127.0.0.1:7410",
    "agent": "my-agent",
    "tokenEnv": "QM_SIGNER_TOKEN"
  },
  "agentName": "my-agent",
  "dryRun": true,
  "limits": { "sessionSpendCap": "0.05", "maxPerPayment": "0.01" }
}`,
      note: "chain.json is your agent's delegation, leaf first, root last (the treasury owner signs it). The key stays in the signer service; the MCP server only ever sees signatures. Set dryRun to false when you're ready to pay.",
    },
  ];
}

export function claudeCode(): Snippet[] {
  return [
    {
      label: "3 · Add it to Claude Code (run in the repo)",
      code: `claude mcp add quartermaster -- node \\
  "$PWD/packages/mcp/node_modules/tsx/dist/cli.mjs" \\
  "$PWD/packages/mcp/src/main.ts" \\
  --config "$PWD/${CFG_DIR}/config.json"`,
      note: "Add --scope project to share it through .mcp.json. Check it with claude mcp list, or /mcp inside a session.",
    },
    {
      label: "Or over Streamable HTTP",
      code: `node packages/mcp/node_modules/tsx/dist/cli.mjs packages/mcp/src/main.ts \\
  --config ${CFG_DIR}/config.json --http --port 8790

claude mcp add --transport http quartermaster http://127.0.0.1:8790/mcp`,
      note: "It binds to loopback. A non-loopback host needs http.tokenEnv set, and the client then sends --header \"Authorization: Bearer $TOKEN\".",
    },
  ];
}

export function claudeDesktop(): Snippet[] {
  return [
    {
      label: "3 · Add to claude_desktop_config.json (Settings → Developer → Edit Config)",
      code: `{
  "mcpServers": {
    "quartermaster": {
      "command": "node",
      "args": [
        "C:\\\\path\\\\to\\\\quartermaster\\\\packages\\\\mcp\\\\node_modules\\\\tsx\\\\dist\\\\cli.mjs",
        "C:\\\\path\\\\to\\\\quartermaster\\\\packages\\\\mcp\\\\src\\\\main.ts",
        "--config",
        "C:\\\\path\\\\to\\\\quartermaster\\\\packages\\\\mcp\\\\.local\\\\my-agent\\\\config.json"
      ],
      "env": { "QM_SIGNER_TOKEN": "…" }
    }
  }
}`,
      note: "Use absolute paths (forward slashes on macOS and Linux), then restart Claude Desktop.",
    },
  ];
}

export function sdk(e: Endpoints): Snippet[] {
  return [
    {
      label: "Use the SDK from the workspace (not on npm yet)",
      code: `// package.json
"dependencies": { "@quartermaster/sdk": "workspace:*" }`,
    },
    {
      label: "Check the budget, then pay inside the rules",
      code: `import { readFile } from "node:fs/promises";
import { createContext, getBudget, payX402 } from "@quartermaster/sdk";

const deployments = JSON.parse(await readFile("deployments/${e.chainId === 440050 ? 44005 : e.chainId}.json", "utf8"));
const ctx = await createContext({ rpcUrl: "${e.rpc}", deployments });

// Your delegation, leaf first, root last (salts as decimal strings).
const chain = JSON.parse(await readFile("chain.json", "utf8"))
  .map((d) => ({ ...d, salt: BigInt(d.salt) }));

const budget = await getBudget(ctx, chain);   // what you can spend, and why
if (!budget.spendable) throw new Error(budget.blockedBy);

const r = await payX402(ctx, "${e.vendors}/webresearch/brief", {
  chain,
  signer,              // a DelegateSigner: address + signTypedData, never a raw key
  maxAmount: 10_000n,  // atomic units: 0.01 tUSD8
  onStatus: (s) => console.log(s.stage),
});
if (!r.ok) console.log(r.stage, r.reason);   // refusals come back in plain words
else console.log(r.tx);                       // signed → submitted → sequenced → verified`,
      note: "The payee and amount come only from the vendor's x402 PaymentRequired, and the payee must be ERC-8004-verified before anything is signed.",
    },
  ];
}

export function http(e: Endpoints): Snippet[] {
  return [
    {
      label: "Read the public backend",
      code: `curl ${e.gateway}/api/vendors        # catalog + ERC-8004 verification
curl ${e.gateway}/api/tree           # live budget tree
curl "${e.gateway}/api/receipts?limit=5"
curl ${e.gateway}/api/org            # chain, treasury, contracts`,
      note: "Read routes are public. Approvals, kill switches and runs need the org's admin token.",
    },
  ];
}

export const TOOLS: { name: string; desc: string }[] = [
  { name: "get_budget", desc: "What this agent can spend right now along its whole chain, the expiry, every rule in plain English, and why spending is blocked if it is." },
  { name: "list_vendors", desc: "The vendor catalog, with each payout wallet checked against the ERC-8004 registry and the verified-payee set." },
  { name: "pay_x402", desc: "Takes a URL and a purpose, nothing else. Pays the vendor's x402 challenge from the budget and reports each stage: signed, submitted, sequenced, verified." },
  { name: "delegate_budget", desc: "Signs a narrower slice for a sub-agent, free and instant. Refused if it's wider or longer than what's left." },
  { name: "hire_agent", desc: "Files a verified agent's escrowed fee in the CFO's approval queue. It never funds the escrow itself." },
  { name: "report", desc: "Records the agent's report with this session's payments, delegations and remaining budget." },
];

export const REFUSALS: { code: string; means: string; todo: string }[] = [
  { code: "VerifiedPayeeEnforcer:payee-not-verified", means: "The payee has no verified ERC-8004 identity, or its wallet isn't the registered one.", todo: "Pick a vendor from the directory." },
  { code: "ERC20TransferAmountEnforcer:allowance-exceeded", means: "The payment would exceed a cap somewhere in the chain above this agent.", todo: "Ask the owner for a bigger budget." },
  { code: "ERC20PeriodTransferEnforcer:transfer-amount-exceeded", means: "Over this period's spending limit.", todo: "Wait for the period to reset." },
  { code: "TimestampEnforcer:expired-delegation", means: "This budget, or one above it, has expired.", todo: "Ask for a new budget." },
  { code: "CannotUseADisabledDelegation()", means: "A budget higher up was revoked.", todo: "Nothing under it can spend again." },
  { code: "CircuitBreakerEnforcer:delegation-tripped", means: "A guardian froze this branch (realm-tripped: the whole treasury).", todo: "Don't retry; wait for the owner." },
  { code: "CircuitBreakerEnforcer:redeemer-quarantined", means: "A guardian quarantined this agent.", todo: "Stop and report; every chain it's in is refused." },
  { code: "LimitedCallsEnforcer:limit-exceeded", means: "This single-use payment was already redeemed.", todo: "Check your receipts: it went through the first time." },
];
