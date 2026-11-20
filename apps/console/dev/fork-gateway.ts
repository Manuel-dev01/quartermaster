/**
 * Dev-only stand-in for services/gateway on a LOCAL FORK (chain 440050), so the judge sandbox can make real payments
 * before the real gateway exists. Real: sandbox sessions, vendors (with on-chain ERC-8004 checks), settlements and
 * the org's balance/contracts. Everything else: the stateful mock (src/mocks/gateway.ts).
 *
 * How it gets a treasury signature without anyone's key: on the fork only, it replaces the ECDSA owner of the
 * Acme treasury's Kernel root validator with a throwaway key (anvil_setStorageAt), signs a root grant to a
 * throwaway "sandbox issuer", and the issuer redelegates 0.05 tUSD8 / 30 min to each visitor's session key.
 * It refuses to run against any chain but 440050, and never broadcasts a transaction.
 *
 *   bash scripts/fork-stack.sh up 21      # anvil :8581, facilitator :8421, vendors :4121
 *   QM_RPC_URL=http://127.0.0.1:8581 QM_FACILITATOR_URL=http://127.0.0.1:8421 QM_VENDORS_URL=http://127.0.0.1:4121 \
 *     pnpm --filter @quartermaster/console gateway:fork          # serves :4521
 *   NEXT_PUBLIC_GATEWAY_URL=http://127.0.0.1:4521 pnpm --filter @quartermaster/console dev
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, erc20Abi, getAddress, keccak256, pad, parseAbi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Org, SandboxSession, Settlement, Vendor } from "@quartermaster/api";
import { checkPayeeAgent, createContext, getBudget, grantRoot, redelegate, type DelegateSigner } from "@quartermaster/sdk";
import { KERNEL_ECDSA_VALIDATOR, TUSD8, delegationHash, type Delegation } from "@quartermaster/x402-aevum";
import { createMockHandler, createMockState } from "../src/mocks/gateway";
import * as fx from "../src/mocks/fixtures";

const REPO = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const RPC = process.env.QM_RPC_URL ?? "http://127.0.0.1:8581";
const FACILITATOR = (process.env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8421").replace(/\/+$/, "");
const VENDORS = (process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4121").replace(/\/+$/, "");
const PORT = Number(process.env.PORT ?? 4521);
const SESSION_CAP = 50_000n;
const SESSION_SECONDS = 30 * 60;

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
const signerOf = (a: ReturnType<typeof privateKeyToAccount>): DelegateSigner & { sign(x: { hash: Hex }): Promise<Hex> } => ({
  address: a.address,
  sign: ({ hash }) => a.sign({ hash }),
  signTypedData: (td) => a.signTypedData(td as never),
});
const toJson = (d: Delegation) => ({ ...d, salt: d.salt.toString(), caveats: d.caveats.map((c) => ({ ...c })) });

async function main() {
  const deployments = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8")) as Record<string, unknown>;
  const ctx = await createContext({ rpcUrl: RPC, deployments });
  if (ctx.chainId !== 440050) throw new Error(`Refusing: ${RPC} is chain ${ctx.chainId}, not the local fork (440050).`);
  const c = ctx.client;
  const treasury = getAddress(fx.TREASURY);
  const rpc = (method: string, params: unknown[]) => c.request({ method: method as never, params: params as never });

  // 1. Fork-only: make a throwaway key the treasury's ECDSA root owner.
  const root = (await c.readContract({ address: treasury, abi: parseAbi(["function rootValidator() view returns (bytes21)"]), functionName: "rootValidator" })) as Hex;
  if (root.toLowerCase() !== `0x01${KERNEL_ECDSA_VALIDATOR.slice(2)}`.toLowerCase()) throw new Error(`The treasury's root validator is ${root}, not the ECDSA validator.`);
  const owner = privateKeyToAccount(generatePrivateKey());
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [treasury, 0n]));
  await rpc("anvil_setStorageAt", [KERNEL_ECDSA_VALIDATOR, slot, pad(owner.address, { size: 32 })]);
  const now = await c.readContract({ address: KERNEL_ECDSA_VALIDATOR, abi: parseAbi(["function ecdsaValidatorStorage(address) view returns (address)"]), functionName: "ecdsaValidatorStorage", args: [treasury] });
  if (getAddress(now) !== owner.address) throw new Error("Couldn't set the fork treasury's owner.");

  // 2. Make sure the treasury holds some tUSD8 on the fork.
  const bal = await c.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [treasury] });
  if (bal < 500_000n) execFileSync("bash", ["scripts/fork-deal.sh", treasury, "10"], { cwd: REPO, env: { ...process.env, FORK_RPC: RPC }, stdio: "ignore" });

  // 3. Root grant: treasury → sandbox issuer (5 tUSD8, a week, verified payees only, breaker realm = treasury).
  const issuer = privateKeyToAccount(generatePrivateKey());
  const rootGrant = await grantRoot(ctx, { treasury, owner: signerOf(owner), delegate: issuer.address, cap: 5_000_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400) });
  const rootHash = delegationHash(rootGrant);
  log("fork gateway: sandbox root grant signed", { root: rootHash, issuer: issuer.address, treasury });

  const sessions = new Map<string, { chain: Delegation[]; session: SandboxSession }>();
  const state = createMockState();
  // Show the real sandbox grant in the mock tree, so the console's tree lines up with the sandbox.
  const sb = state.tree.find((n) => n.id === fx.H.sandbox);
  if (sb) Object.assign(sb, { id: rootHash, delegate: issuer.address, cap: "5000000", spent: "0", remaining: "5000000", period: null });
  const mock = createMockHandler(state, { live: true });

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const err = (status: number, error: string) => json({ error }, status);

  const vendors = async () => {
    const r = (await (await fetch(`${VENDORS}/`)).json()) as { vendors: { name: string; agentId: string; payTo: string; resource: { url: string; price: string; description: string } }[] };
    return Promise.all(
      r.vendors.map(async (v) => {
        const key = new URL(v.resource.url).pathname.split("/")[1]!;
        const chk = await checkPayeeAgent(ctx, getAddress(v.payTo), BigInt(v.agentId));
        return Vendor.parse({ key, name: v.name, agentId: v.agentId, payTo: getAddress(v.payTo), verified: chk.ok, verifiedReason: chk.ok ? `ERC-8004 agent ${v.agentId}, in the verified payee set.` : chk.reason, resourceUrl: v.resource.url, price: v.resource.price, description: v.resource.description });
      }),
    );
  };

  const handle = async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    const p = u.pathname.replace(/\/+$/, "");
    let m: RegExpMatchArray | null;
    try {
      if (req.method === "GET" && p === "/api/org") {
        const balance = await c.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [treasury] });
        const contracts = Object.fromEntries(Object.entries(deployments).filter(([, v]) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v as string))) as Record<string, string>;
        return json(Org.parse({ ...fx.org(), chainId: 440050, network: "eip155:440050", explorer: "", treasuryBalance: balance.toString(), contracts, facilitator: { url: FACILITATOR, relayer: fx.RELAYER, relayerGasWei: null } }));
      }
      if (req.method === "GET" && p === "/api/vendors") return json(await vendors());
      if (req.method === "POST" && p === "/api/sandbox/session") {
        const b = (await req.json().catch(() => ({}))) as { address?: string };
        if (!b.address || !/^0x[0-9a-fA-F]{40}$/.test(b.address)) return err(400, "That isn't an address.");
        const address = getAddress(b.address);
        const have = sessions.get(address);
        if (have && have.session.expiresAt * 1000 > Date.now()) return json(have.session);
        const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
        const link = await redelegate(ctx, { parent: rootGrant, signer: signerOf(issuer), delegate: address, cap: SESSION_CAP, expiresAt: BigInt(expiresAt), realm: treasury });
        const session = SandboxSession.parse({ address, chain: [toJson(link), toJson(rootGrant)], cap: SESSION_CAP.toString(), expiresAt, vendorsUrl: VENDORS, facilitatorUrl: FACILITATOR, remaining: SESSION_CAP.toString() });
        sessions.set(address, { chain: [link, rootGrant], session });
        log("sandbox session", { address, link: delegationHash(link) });
        return json(session);
      }
      if (req.method === "GET" && (m = p.match(/^\/api\/sandbox\/session\/(0x[0-9a-fA-F]{40})$/))) {
        const s = sessions.get(getAddress(m[1]!));
        if (!s) return err(404, "There's no sandbox session for that key. Start a new one.");
        const b = await getBudget(ctx, s.chain);
        return json(SandboxSession.parse({ ...s.session, remaining: b.remaining?.toString() ?? null }));
      }
      if (req.method === "GET" && (m = p.match(/^\/api\/settlements\/(.+)$/))) {
        const r = await fetch(`${FACILITATOR}/settlements/${encodeURIComponent(decodeURIComponent(m[1]!))}`);
        if (r.status === 404) return err(404, "The facilitator has no settlement with that id.");
        const v = (await r.json()) as { id: string; status: string; finality: string | null; transaction: string | null; explorerUrl: string | null; errorMessage: string | null };
        return json(Settlement.parse({ id: v.id, status: v.status, finality: v.finality ?? null, transaction: v.transaction, explorerUrl: null, errorMessage: v.errorMessage }));
      }
      if (req.method === "GET" && p === "/api/health") {
        const f = await fetch(`${FACILITATOR}/health`).then((r) => r.ok).catch(() => false);
        const v = await fetch(`${VENDORS}/health`).then((r) => r.ok).catch(() => false);
        return json({ ok: f && v, chainId: 440050, services: { facilitator: f, vendors: v, mock: true } });
      }
    } catch (e) {
      log("route failed", { path: p, error: (e as Error).message });
      return err(500, (e as Error).message);
    }
    return (await mock(req)) ?? err(404, `No route for ${req.method} ${p}.`);
  };

  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, last-event-id", "access-control-allow-methods": "GET, POST, OPTIONS" };
  createServer(async (inc: IncomingMessage, out: ServerResponse) => {
    if (inc.method === "OPTIONS") return void out.writeHead(204, cors).end();
    const chunks: Buffer[] = [];
    for await (const ch of inc) chunks.push(ch as Buffer);
    const req = new Request(`http://127.0.0.1:${PORT}${inc.url}`, {
      method: inc.method,
      headers: Object.fromEntries(Object.entries(inc.headers).filter(([, v]) => typeof v === "string")) as Record<string, string>,
      body: inc.method === "GET" || inc.method === "HEAD" ? undefined : Buffer.concat(chunks),
    });
    const res = await handle(req);
    out.writeHead(res.status, { ...Object.fromEntries(res.headers), ...cors });
    if (!res.body) return void out.end();
    const reader = res.body.getReader();
    inc.on("close", () => void reader.cancel().catch(() => {}));
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) break;
      out.write(value);
    }
    out.end();
  }).listen(PORT, "127.0.0.1", () => log("fork gateway up", { url: `http://127.0.0.1:${PORT}`, rpc: RPC, facilitator: FACILITATOR, vendors: VENDORS }));
}

main().catch((e) => {
  console.error(`fork gateway failed: ${(e as Error).message}`);
  process.exit(1);
});
