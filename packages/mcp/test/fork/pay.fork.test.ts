/**
 * Fork integration: the MCP tools pay a real x402 vendor through the real facilitator on a local Aevum fork.
 *
 *   bash scripts/fork-stack.sh up 14
 *   QM_RPC_URL=http://127.0.0.1:8574 QM_VENDORS_URL=http://127.0.0.1:4114 pnpm --filter @quartermaster/mcp test:fork
 *
 * Skips unless the RPC is chain 440050 (never Aevum), the vendors service answers, and the qm-* keystores exist.
 * The chain (treasury → growth → research) is signed with castSigner, so keys stay inside `cast`.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, getAddress, http, parseAbi, type Hex } from "viem";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn } from "node:child_process";
import { castSigner, createContext, grantRoot, redelegate } from "@quartermaster/sdk";
import { TUSD8, tusd8Abi, type Delegation } from "@quartermaster/x402-aevum";
import { REPO, parseConfig, toJson } from "../../src/config";
import { createRuntime } from "../../src/runtime";
import { createQmServer } from "../../src/server";
import { Session } from "../../src/session";
import { details, texts } from "../unit/helpers";

const RPC = process.env.QM_RPC_URL ?? "http://127.0.0.1:8574";
const VENDORS = process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4114";
const DEPLOYMENTS = resolve(REPO, "deployments/44005.json");
const TREASURY = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");

async function ready(): Promise<string | undefined> {
  try {
    const id = await createPublicClient({ transport: http(RPC, { timeout: 5_000, retryCount: 0 }) }).getChainId();
    if (id !== 440050) return `RPC ${RPC} is chain ${id}, not the fork`;
    const v = await fetch(`${VENDORS}/health`, { signal: AbortSignal.timeout(5_000) });
    if (!v.ok) return "vendors service not healthy";
    for (const k of ["qm-cfo", "qm-agent-growth", "qm-agent-research"]) if (!existsSync(resolve(REPO, ".secrets/keystores", k))) return `no keystore ${k}`;
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}
const skip = await ready();
if (skip) console.warn(`[mcp fork tests] skipped: ${skip}`);

describe.skipIf(!!skip)("MCP server on the fork", () => {
  let dir: string;
  let guardian: `0x${string}`;
  let chain: Delegation[];
  let client: Client;
  let close: () => Promise<void>;
  const pub = createPublicClient({ transport: http(RPC) });

  beforeAll(async () => {
    const ctx = await createContext({ rpcUrl: RPC, deployments: (await import(DEPLOYMENTS, { with: { type: "json" } })).default });
    const bal = await ctx.client.readContract({ address: TUSD8.address, abi: tusd8Abi, functionName: "balanceOf", args: [TREASURY] });
    if (bal < 100_000n) throw new Error(`Treasury has ${bal} atomic tUSD8 on the fork: FORK_RPC=${RPC} bash scripts/fork-deal.sh ${TREASURY} 10`);
    const cfo = castSigner("qm-cfo", REPO);
    const growth = castSigner("qm-agent-growth", REPO);
    const research = castSigner("qm-agent-research", REPO);
    guardian = castSigner("qm-guardian", REPO).address;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const root = await grantRoot(ctx, { treasury: TREASURY, owner: cfo, delegate: growth.address, cap: 100_000n, expiresAt: now + 7_200n });
    const mid = await redelegate(ctx, { parent: root, signer: growth, delegate: research.address, cap: 50_000n, expiresAt: now + 3_600n, realm: TREASURY });
    chain = [mid, root];
    dir = mkdtempSync(join(tmpdir(), "qm-mcp-fork-"));
    writeFileSync(join(dir, "chain.json"), toJson({ chain, realm: TREASURY }, 2));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        rpcUrl: RPC,
        deploymentsFile: DEPLOYMENTS,
        vendorsUrl: VENDORS,
        chainFile: "chain.json",
        signer: { kind: "cast", name: "qm-agent-research", repo: REPO },
        agentName: "research",
        realm: TREASURY,
        delegationsOutDir: "delegations",
        reportsFile: "reports.jsonl",
        limits: { sessionSpendCap: "0.03", maxPerPayment: "0.015" },
        hire: { validator: guardian, approvalsDb: "approvals.sqlite", maxFee: "0.05" },
      }),
    );
    const cfg = parseConfig(JSON.parse((await import("node:fs")).readFileSync(join(dir, "config.json"), "utf8")), dir);
    const rt = await createRuntime(cfg);
    const server = createQmServer(rt, new Session(cfg, "fork"));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    client = new Client({ name: "qm-fork-test", version: "0.0.0" });
    await client.connect(ct);
    close = async () => {
      await client.close();
      await server.close();
    };
  });
  afterAll(async () => close?.());

  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });

  it("lists vendors with the verified set from the ERC-8004 registry", async () => {
    const r = await call("list_vendors");
    expect(r.isError).toBe(false);
    const v = details(r).vendors as { name: string; verified: boolean }[];
    expect(v.find((x) => x.name === "WebResearch")!.verified).toBe(true);
    expect(v.find((x) => x.name === "ShadyData")!.verified).toBe(false);
  });

  it("pays WebResearch through pay_x402 and the budget drops by the price", async () => {
    const before = details(await call("get_budget"));
    expect(before.remaining).toBe("0.05 tUSD8");
    const r = await call("pay_x402", { url: `${VENDORS}/webresearch/brief?topic=mcp`, purpose: "fork-test" });
    expect(r.isError, texts(r)[0]).toBe(false);
    const d = details(r);
    expect(d.amount).toBe("0.008 tUSD8");
    const receipt = await pub.getTransactionReceipt({ hash: d.tx as Hex });
    expect(receipt.status).toBe("success");
    expect(texts(r)[2]).toMatch(/^<<<UNTRUSTED_VENDOR_DATA/);
    const after = details(await call("get_budget"));
    expect(after.remaining).toBe("0.042 tUSD8");
    console.log(`[mcp fork] paid 0.008 tUSD8, tx ${d.tx}`);
  });

  it("refuses ShadyData before signing", async () => {
    const r = await call("pay_x402", { url: `${VENDORS}/shadydata/data`, purpose: "fork-test" });
    expect(r.isError).toBe(true);
    expect(texts(r)[0]).toMatch(/isn't in the verified payee set/);
  });

  it("delegates a narrower slice and refuses a wider one", async () => {
    const wide = await call("delegate_budget", { to: "0x00000000000000000000000000000000000c0de1", cap: "0.05", expiry: "20m" });
    expect(wide.isError).toBe(true);
    expect(texts(wide)[0]).toMatch(/wider than your own remaining budget \(0\.042 tUSD8\)/);
    const ok = await call("delegate_budget", { to: "0x00000000000000000000000000000000000c0de1", cap: "0.01", expiry: "20m" });
    expect(ok.isError, texts(ok)[0]).toBe(false);
  });

  it("a sub-agent pays from the chain file delegate_budget wrote (4 links with the leaf)", async () => {
    const translator = castSigner("qm-agent-translator", REPO);
    const r = await call("delegate_budget", { to: translator.address, cap: "0.012", expiry: "20m" });
    expect(r.isError, texts(r)[0]).toBe(false);
    const childFile = details(r).chainFile as string;
    const cfg = parseConfig(
      {
        rpcUrl: RPC,
        deploymentsFile: DEPLOYMENTS,
        vendorsUrl: VENDORS,
        chainFile: childFile,
        signer: { kind: "cast", name: "qm-agent-translator", repo: REPO },
        agentName: "sub-research",
      },
      dir,
    );
    const rt = await createRuntime(cfg);
    expect(rt.chain).toHaveLength(3);
    const server = createQmServer(rt, new Session(cfg, "sub"));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const sub = new Client({ name: "qm-sub-test", version: "0.0.0" });
    await sub.connect(ct);
    try {
      const p = await sub.callTool({ name: "pay_x402", arguments: { url: `${VENDORS}/webresearch/brief?topic=sub`, purpose: "sub" } }, undefined, { timeout: 120_000 });
      expect(p.isError, texts(p)[0]).toBe(false);
      const receipt = await pub.getTransactionReceipt({ hash: details(p).tx as Hex });
      expect(receipt.status).toBe("success");
      expect(details(await sub.callTool({ name: "get_budget", arguments: {} })).remaining).toBe("0.004 tUSD8");
      console.log(`[mcp fork] sub-agent paid 0.008 tUSD8 through a 4-link chain, tx ${details(p).tx}`);
    } finally {
      await sub.close();
      await server.close();
    }
  });

  it("hire_agent queues the escrowed fee for the CFO and funds nothing", async () => {
    const escrow = (await import(DEPLOYMENTS, { with: { type: "json" } })).default.EngagementEscrow as `0x${string}`;
    const heldBefore = await pub.readContract({ address: escrow, abi: parseAbi(["function totalHeld() view returns (uint256)"]), functionName: "totalHeld" });
    const r = await call("hire_agent", { agentId: "3", allowance: "0.005", fee: "0.02", task: "Translate the MCP brief into Spanish." });
    expect(r.isError, texts(r)[0]).toBe(false);
    const d = details(r);
    expect(d.status).toBe("pending_approval");
    expect(d.approvalId).toMatch(/^apr-/);
    expect(d.validator).toBe(guardian);
    const heldAfter = await pub.readContract({ address: escrow, abi: parseAbi(["function totalHeld() view returns (uint256)"]), functionName: "totalHeld" });
    expect(heldAfter).toBe(heldBefore);
    console.log(`[mcp fork] hire queued as ${d.approvalId} (engagement ${d.engagementId})`);
  });

  it("runs as a stdio process (main.ts) and pays MarketData", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve(REPO, "packages/mcp/node_modules/tsx/dist/cli.mjs"), resolve(REPO, "packages/mcp/src/main.ts"), "--config", join(dir, "config.json")],
      stderr: "pipe",
    });
    const c2 = new Client({ name: "qm-stdio-test", version: "0.0.0" });
    await c2.connect(transport);
    try {
      const { tools } = await c2.listTools();
      expect(tools).toHaveLength(6);
      const r = await c2.callTool({ name: "pay_x402", arguments: { url: `${VENDORS}/marketdata/report?topic=mcp`, purpose: "stdio" } }, undefined, { timeout: 120_000 });
      expect(r.isError, texts(r)[0]).toBe(false);
      expect(details(r).amount).toBe("0.01 tUSD8");
      console.log(`[mcp fork] stdio paid 0.01 tUSD8, tx ${details(r).tx}`);
    } finally {
      await c2.close();
    }
  });

  it("serves Streamable HTTP (main.ts --http) in dry-run", async () => {
    const port = 8795;
    const proc = spawn(
      process.execPath,
      [resolve(REPO, "packages/mcp/node_modules/tsx/dist/cli.mjs"), resolve(REPO, "packages/mcp/src/main.ts"), "--config", join(dir, "config.json"), "--http", "--port", String(port), "--dry-run"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      let up = false;
      for (let i = 0; i < 60 && !up; i++) {
        up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
        if (!up) await new Promise((r) => setTimeout(r, 1_000));
      }
      expect(up).toBe(true);
      const c3 = new Client({ name: "qm-http-test", version: "0.0.0" });
      await c3.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      expect((await c3.listTools()).tools).toHaveLength(6);
      const r = await c3.callTool({ name: "pay_x402", arguments: { url: `${VENDORS}/webresearch/brief`, purpose: "http" } }, undefined, { timeout: 120_000 });
      expect(r.isError, texts(r)[0]).toBe(false);
      expect(texts(r)[0]).toMatch(/^Dry run: would pay 0.008 tUSD8/);
      await c3.close();
    } finally {
      proc.kill();
    }
  });
});
