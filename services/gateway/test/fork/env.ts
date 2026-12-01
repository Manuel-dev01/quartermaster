/**
 * Fork-test environment: the disposable fork stack (`bash scripts/fork-stack.sh up 22`: anvil :8582, facilitator
 * :8422, vendors :4122), a real signer on :4521 with a temp vault (qm-cfo and qm-guardian imported by path inside
 * the vault; ops and sandbox generated), and the gateway on :4520. Skips with a reason when anything is missing.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { createPublicClient, createTestClient, http, type Address, type PublicClient } from "viem";
import { createContext, type QmContext } from "@quartermaster/sdk";
import { SignerStore, Vault, budgetFrom, createSignerApp, delegationVerifier, discoverRedeemer, parsePolicies, parseTxPolicy, remoteSigner } from "@quartermaster/signer";
import { buildGateway, readGatewayConfig } from "../../src";
import { DEPLOYMENTS, REPO } from "../helpers";

export const FORK_RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8582";
export const FAC = (process.env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8422").replace(/\/$/, "");
export const VENDORS = (process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4122").replace(/\/$/, "");
export const SIGNER_PORT = 4521;
export const GATEWAY_PORT = 4520;
export const SIGNER_TOKEN = "fork-gateway-signer-token-0123456789";
export const ADMIN = "fork-gateway-admin-token-0123456789ab";
const ks = (n: string) => [resolve(REPO, ".secrets/keystores", n), resolve(REPO, ".secrets", `${n}.pw`)] as const;

export const client = createPublicClient({ transport: http(FORK_RPC, { retryCount: 0 }), cacheTime: 0 }) as PublicClient;
export const testClient = createTestClient({ mode: "anvil", transport: http(FORK_RPC) });

export async function unavailable(): Promise<string | undefined> {
  try {
    if ((await client.getChainId()) !== 440050) return "FORK_RPC isn't the local Aevum fork (440050)";
  } catch {
    return `no fork at ${FORK_RPC}`;
  }
  for (const u of [FAC, VENDORS]) if (!(await fetch(`${u}/health`).then((r) => r.ok).catch(() => false))) return `${u} isn't up`;
  for (const n of ["qm-cfo", "qm-guardian"]) if (!ks(n).every((p) => existsSync(p))) return `keystore ${n} missing`;
  return undefined;
}

export function dealTusd8(to: Address, amount: string) {
  execFileSync("bash", ["scripts/fork-deal.sh", to, amount], { cwd: REPO, env: { ...process.env, FORK_RPC }, stdio: "ignore" });
}

/** Listen on `port` (4520–4539 per the lead's port plan); if something else holds it, on any free port. */
async function listenOn(fetchFn: (r: Request) => Response | Promise<Response>, port: number): Promise<{ server: ReturnType<typeof serve>; url: string }> {
  for (const p of [port, 0]) {
    const server = serve({ fetch: fetchFn, hostname: "127.0.0.1", port: p });
    const ok = await new Promise<boolean>((res) => {
      server.once("listening", () => res(true));
      server.once("error", () => res(false));
    });
    if (ok) return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    server.close();
    console.warn(`[gateway fork] port ${p} is busy; using a free port`);
  }
  throw new Error("couldn't listen");
}

export async function startForkStack() {
  const dir = mkdtempSync(join(tmpdir(), "qm-gw-fork-"));
  const ctx: QmContext = await createContext({ rpcUrl: FORK_RPC, deployments: DEPLOYMENTS, client });
  const vault = await Vault.open(join(dir, "vault"), Buffer.from("fork-gateway-master"), { scryptN: 2 ** 10 });
  await vault.importKeystore("cfo", ...ks("qm-cfo"), { kernelOwner: true, label: "qm-cfo" });
  await vault.importKeystore("guardian", ...ks("qm-guardian"), { label: "qm-guardian" });
  vault.generate("ops");
  vault.generate("sandbox");
  const relayer = await discoverRedeemer(FAC);
  const signerApp = createSignerApp({
    vault,
    store: new SignerStore(join(dir, "signer.sqlite")),
    env: { dep: ctx.dep, chainId: ctx.chainId, redeemers: relayer ? [relayer] : [] },
    policies: {
      guardian: { tx: parseTxPolicy("guardian", DEPLOYMENTS) },
      ops: { tx: parseTxPolicy("ops", DEPLOYMENTS) },
      // the shipped policy file: redelegation caps plus the revoke-only tx policy
      sandbox: parsePolicies(JSON.parse(readFileSync(resolve(REPO, "deploy/config/signer-policies.json"), "utf8")), DEPLOYMENTS).sandbox!,
    },
    budgetOf: budgetFrom(ctx),
    verifyDelegation: delegationVerifier(ctx),
    tokens: [{ token: SIGNER_TOKEN, agents: "*" }],
  });
  const { server: signerServer, url: signerUrl } = await listenOn(signerApp.fetch, SIGNER_PORT);
  const [cfo, guardian, ops, issuer] = await Promise.all(["cfo", "guardian", "ops", "sandbox"].map((n) => remoteSigner(signerUrl, SIGNER_TOKEN, n)));
  for (const a of [guardian!.address, ops!.address]) await testClient.setBalance({ address: a, value: 10n ** 19n });

  const cfg = readGatewayConfig({
    QM_RPC_URL: FORK_RPC,
    QM_FACILITATOR_URL: FAC,
    QM_VENDORS_URL: VENDORS,
    QM_SIGNER_URL: signerUrl,
    QM_SIGNER_TOKEN: SIGNER_TOKEN,
    QM_GATEWAY_ADMIN_TOKEN: ADMIN,
    QM_GATEWAY_DB: join(dir, "gateway.sqlite"),
    QM_APPROVALS_DB: join(dir, "approvals.sqlite"),
    QM_SANDBOX_ROOT_FILE: join(dir, "sandbox-root.json"),
    QM_GATEWAY_TREE_CACHE_MS: "0",
    QM_GATEWAY_PORT: String(GATEWAY_PORT),
  });
  const g = await buildGateway(cfg, { loops: false });
  const { server: gwServer, url: gateway } = await listenOn(g.app.fetch, GATEWAY_PORT);
  const stop = () => {
    g.close();
    gwServer.close();
    signerServer.close();
    vault.close();
  };
  return { dir, ctx, cfg, g, gateway, signerUrl, cfo: cfo!, guardian: guardian!, ops: ops!, issuer: issuer!, relayer, stop };
}

export async function call<T>(gateway: string, method: string, path: string, body?: unknown, admin = false): Promise<{ status: number; json: T }> {
  const r = await fetch(`${gateway}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(admin ? { authorization: `Bearer ${ADMIN}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as T };
}
