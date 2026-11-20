/**
 * Write a ready-to-use MCP config and delegation chain for a fresh sub-agent on a local fork (chain 440050 only).
 *
 *   pnpm --filter @quartermaster/mcp exec tsx scripts/fork-subagent.ts --rpc http://127.0.0.1:8574 --vendors http://127.0.0.1:4114
 *
 * The CFO (qm-cfo) grants the treasury's root delegation to the parent agent (qm-agent-growth), which redelegates a
 * narrower slice to the sub-agent (qm-agent-research). Everything is signed through castSigner: the keys stay
 * inside `cast`. Grants are signatures, so nothing is broadcast. Refuses to run against anything but the fork.
 *
 * Options: --agent <qm-*> (default qm-agent-research)  --parent <qm-*> (default qm-agent-growth; same as --agent
 * for a one-link chain)  --cap <tUSD8> root cap (0.50)  --sub-cap <tUSD8> (0.20)  --hours <n> (24)
 * --session-cap <tUSD8> (0.10)  --treasury <0x…>  --out <dir> (packages/mcp/.local/<agent>)  --dry-run
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import { castSigner, createContext, describeDelegation, getBudget, grantRoot, redelegate } from "@quartermaster/sdk";
import { AEVUM_FORK_CHAIN_ID, TUSD8, tusd8Abi, type Delegation } from "@quartermaster/x402-aevum";
import { REPO, toJson } from "../src/config";

const argv = process.argv.slice(2);
const opt = (k: string, d?: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const flag = (k: string) => argv.includes(`--${k}`);

const rpc = opt("rpc", process.env.QM_RPC_URL ?? "http://127.0.0.1:8574")!;
const vendors = opt("vendors", process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4114")!;
const agentName = opt("agent", "qm-agent-research")!;
const parentName = opt("parent", "qm-agent-growth")!;
const cap = parseUnits(opt("cap", "0.50")!, 6);
const subCap = parseUnits(opt("sub-cap", "0.20")!, 6);
const hours = BigInt(opt("hours", "24")!);
const out = resolve(opt("out", resolve(REPO, `packages/mcp/.local/${agentName}`))!);
const deploymentsFile = resolve(REPO, "deployments/44005.json");

const ctx = await createContext({ rpcUrl: rpc, deployments: JSON.parse(readFileSync(deploymentsFile, "utf8")) });
if (ctx.chainId !== AEVUM_FORK_CHAIN_ID) throw new Error(`Refusing: ${rpc} is chain ${ctx.chainId}, not the local fork (${AEVUM_FORK_CHAIN_ID}).`);
const treasury: Address = getAddress(
  opt("treasury") ?? JSON.parse(readFileSync(resolve(REPO, "docs/evidence/g1-44005-a.json"), "utf8")).treasury,
);

const cfo = castSigner("qm-cfo", REPO);
const parent = castSigner(parentName, REPO);
const agent = agentName === parentName ? parent : castSigner(agentName, REPO);
const now = BigInt(Math.floor(Date.now() / 1000));
const expiresAt = now + hours * 3_600n;

const root = await grantRoot(ctx, { treasury, owner: cfo, delegate: parent.address, cap, expiresAt });
const chain: Delegation[] = [root];
if (agent !== parent) chain.unshift(await redelegate(ctx, { parent: root, signer: parent, delegate: agent.address, cap: subCap, expiresAt: expiresAt - 60n, realm: treasury }));

const budget = await getBudget(ctx, chain);
const balance = await ctx.client.readContract({ address: TUSD8.address, abi: tusd8Abi, functionName: "balanceOf", args: [treasury] });

const config = {
  rpcUrl: rpc,
  deploymentsFile,
  vendorsUrl: vendors,
  chainFile: "chain.json",
  signer: { kind: "cast", name: agentName, repo: REPO },
  agentName: agentName.replace(/^qm-agent-/, ""),
  realm: treasury,
  dryRun: flag("dry-run"),
  delegationsOutDir: "delegations",
  reportsFile: "reports.jsonl",
  limits: { sessionSpendCap: opt("session-cap", "0.10")!, maxPerPayment: "0.05", sessionDelegationCap: "0.10", callsPerMinute: 60, paymentsPerMinute: 10, maxBodyChars: 4000, payTimeoutMs: 45000 },
  // hire_agent files escrowed fees in the agents runtime's CFO queue (services/agents/data/approvals-440050.sqlite).
  hire: { validator: castSigner("qm-guardian", REPO).address, deadlineHours: 2, minResponse: 80, maxAllowance: "0.02", maxFee: "0.05" },
  extractor: { enabled: false, apiKeyEnv: "DEEPSEEK_API_KEY" },
  http: { host: "127.0.0.1", port: 8790 },
};
mkdirSync(out, { recursive: true });
writeFileSync(resolve(out, "chain.json"), toJson({ chain, realm: treasury }, 2));
writeFileSync(resolve(out, "config.json"), JSON.stringify(config, null, 2));

console.log(`treasury ${treasury}: ${formatUnits(balance, 6)} tUSD8 on the fork`);
for (const d of [...chain].reverse()) console.log(" -", describeDelegation(ctx, d).join(" "));
console.log(`budget: ${budget.remaining !== undefined ? formatUnits(budget.remaining, 6) : "uncapped"} tUSD8, spendable=${budget.spendable}`);
if (balance < subCap) console.log(`! top up first: FORK_RPC=${rpc} bash scripts/fork-deal.sh ${treasury} 10`);
console.log(`wrote ${resolve(out, "config.json")} and chain.json`);
console.log(`claude mcp add quartermaster-${config.agentName} -- node "${resolve(REPO, "packages/mcp/node_modules/tsx/dist/cli.mjs")}" "${resolve(REPO, "packages/mcp/src/main.ts")}" --config "${resolve(out, "config.json")}"`);
