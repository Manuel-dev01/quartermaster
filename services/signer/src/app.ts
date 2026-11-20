/**
 * The signer's loopback HTTP API (Hono). Bearer-token auth; a token may be scoped to some agents.
 *
 *   GET  /health                               no auth
 *   GET  /agents                               agents this token may use (address, Kernel-owner flag, policy)
 *   GET  /agents/:agent                        one agent
 *   GET  /agents/:agent/grants                 delegations the signer knows that were granted to this agent
 *   POST /agents/:agent/sign-delegation        {typedData}  → {signature, delegationHash, kind} | 403 refusal
 *   POST /agents/:agent/sign-hash              {hash}       → {signature}  (Kernel owners only)
 *   POST /sign-tx                              {agent, tx}  → {signedTx, hash}  (keys with a tx policy: exact contracts/functions, caps)
 *   POST /delegations                          {delegation} → {hash}  (signature checked on chain: EOA or ERC-1271)
 *   GET  /delegations/:hash
 *   GET  /audit?agent=&limit=
 *
 * A refusal is HTTP 403 `{refused: true, code, reason, delegationHash?, realm?}`, and is reported to the watchtower.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { getAddress, keccak256, type Hex } from "viem";
import { z } from "zod";
import { TokenBucketLimiter, delegationHash, delegationTypedData, type Delegation } from "@quartermaster/x402-aevum";
import type { Budget } from "@quartermaster/sdk";
import {
  DEFAULT_POLICY,
  checkDelegation,
  parseDelegationRequest,
  realmHint,
  type AgentPolicy,
  type PolicyEnv,
  type Refusal,
} from "./policy";
import type { Reporter } from "./reporter";
import { checkTx } from "./txpolicy";
import type { SignerStore } from "./store";
import type { AgentInfo, Vault } from "./vault";

export interface TokenGrant {
  token: string;
  /** Agent names this token may use, or "*" for all. */
  agents: string[] | "*";
}

export interface SignerDeps {
  vault: Vault;
  store: SignerStore;
  env: PolicyEnv;
  /** Per-agent overrides of DEFAULT_POLICY. */
  policies?: Record<string, Partial<AgentPolicy>>;
  defaultPolicy?: AgentPolicy;
  budgetOf: (chain: Delegation[]) => Promise<Budget>;
  /** Is this registered delegation really signed by its delegator? (viem verifyTypedData: EOA or ERC-1271.) */
  verifyDelegation: (d: Delegation) => Promise<boolean>;
  tokens: TokenGrant[];
  report?: Reporter;
  log?: (e: { level: string; msg: string; [k: string]: unknown }) => void;
  now?: () => number;
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/);
const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => getAddress(s));
export const wireDelegationSchema = z.object({
  delegate: addressSchema,
  delegator: addressSchema,
  authority: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  caveats: z.array(z.object({ enforcer: addressSchema, terms: hex, args: hex.optional() })).max(32),
  salt: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform((v) => BigInt(v)),
  signature: hex,
});
export const toDelegation = (w: z.infer<typeof wireDelegationSchema>): Delegation => ({
  delegate: w.delegate,
  delegator: w.delegator,
  authority: w.authority as Hex,
  caveats: w.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms as Hex, args: (c.args ?? "0x") as Hex })),
  salt: w.salt,
  signature: w.signature as Hex,
});

export function policyFor(deps: Pick<SignerDeps, "policies" | "defaultPolicy">, name: string): AgentPolicy {
  return { ...(deps.defaultPolicy ?? DEFAULT_POLICY), ...(deps.policies?.[name] ?? {}) };
}

export function createSignerApp(deps: SignerDeps) {
  const app = new Hono<{ Variables: { grant: TokenGrant } }>();
  const grants = deps.tokens.map((t) => {
    if (t.token.length < 24) throw new Error("Signer API tokens must be at least 24 characters.");
    return { ...t, d: digest(t.token) };
  });
  const limiters = new Map<string, TokenBucketLimiter>();
  const limiter = (name: string) => {
    let l = limiters.get(name);
    if (!l) {
      const p = policyFor(deps, name);
      l = new TokenBucketLimiter({ capacity: p.burst, refillPerSecond: p.ratePerMinute / 60 }, deps.now ?? Date.now);
      limiters.set(name, l);
    }
    return l;
  };
  const log = deps.log ?? (() => {});

  const lookup = (h: Hex) => deps.store.getDelegation(h);

  const refuseWith = (c: Context, agent: AgentInfo, action: "sign-delegation" | "sign-hash", r: Refusal) => {
    deps.store.audit({ agent: agent.name, action, outcome: "refused", code: r.code, reason: r.reason, delegationHash: r.delegationHash ?? null, kind: null });
    log({ level: "warn", msg: "refused", agent: agent.name, code: r.code, reason: r.reason });
    deps.report?.({
      agent: agent.address,
      agentName: agent.name,
      delegationHash: r.delegationHash,
      realm: r.realm,
      reason: r.reason,
      code: r.code,
      source: "signer",
      kind: r.code === "budget-unavailable" ? "error" : "denied",
      at: new Date().toISOString(),
    });
    return c.json({ refused: true, code: r.code, reason: r.reason, delegationHash: r.delegationHash, realm: r.realm }, 403);
  };

  app.get("/health", (c) => c.json({ ok: true, service: "@quartermaster/signer", chainId: deps.env.chainId, agents: deps.vault.list().length }));

  app.use("*", async (c, next) => {
    const h = c.req.header("authorization") ?? "";
    const m = /^Bearer (.+)$/.exec(h);
    if (!m) return c.json({ error: "Missing bearer token." }, 401);
    const d = digest(m[1]!);
    const g = grants.find((x) => timingSafeEqual(x.d, d));
    if (!g) return c.json({ error: "That token isn't valid for this signer." }, 401);
    c.set("grant", g);
    await next();
  });

  const agentOf = (c: Context<{ Variables: { grant: TokenGrant } }>): AgentInfo | Response => {
    const name = c.req.param("agent") ?? "";
    const g = c.get("grant");
    const a = deps.vault.get(name);
    if (!a) return c.json({ error: `There's no agent "${name}" in this signer.` }, 404);
    if (g.agents !== "*" && !g.agents.includes(name)) return c.json({ error: `This token can't use agent "${name}".` }, 403);
    return a;
  };
  const view = (a: AgentInfo) => json({ name: a.name, address: a.address, kernelOwner: a.kernelOwner, policy: policyFor(deps, a.name) });

  app.get("/agents", (c) => {
    const g = c.get("grant");
    return c.json(deps.vault.list().filter((a) => g.agents === "*" || g.agents.includes(a.name)).map(view));
  });

  app.get("/agents/:agent", (c) => {
    const a = agentOf(c);
    return a instanceof Response ? a : c.json(view(a));
  });

  app.get("/agents/:agent/grants", (c) => {
    const a = agentOf(c);
    if (a instanceof Response) return a;
    return c.json(json(deps.store.grantsTo(a.address)));
  });

  app.post("/agents/:agent/sign-delegation", async (c) => {
    const a = agentOf(c);
    if (a instanceof Response) return a;
    const body = (await c.req.json().catch(() => undefined)) as { typedData?: unknown } | undefined;
    const parsed = parseDelegationRequest(body?.typedData, deps.env);
    const child = parsed.ok ? parsed.child : undefined;
    if (!parsed.ok) return refuseWith(c, a, "sign-delegation", { ...parsed, realm: parsed.realm });
    if (!limiter(a.name).take(a.name)) {
      const p = policyFor(deps, a.name);
      return refuseWith(c, a, "sign-delegation", {
        ok: false,
        code: "rate-limited",
        reason: `Too many signing requests from this agent (limit ${p.ratePerMinute} per minute, burst ${p.burst}).`,
        delegationHash: delegationHash(parsed.child),
        realm: realmHint(deps.env, child, lookup),
      });
    }
    const v = await checkDelegation({ env: deps.env, policy: policyFor(deps, a.name), agent: a.address, child: parsed.child, lookup, budgetOf: deps.budgetOf });
    if (!v.ok) return refuseWith(c, a, "sign-delegation", { ...v, realm: v.realm ?? realmHint(deps.env, child, lookup) });
    const signature = await deps.vault.withAccount(a.name, (acct) => acct.signTypedData(delegationTypedData(v.child, deps.env.chainId, deps.env.dep.KernelDelegationManager)));
    deps.store.putDelegation({ ...v.child, signature }, "signed");
    deps.store.audit({ agent: a.name, action: "sign-delegation", outcome: "signed", code: null, reason: null, delegationHash: v.hash, kind: v.kind });
    log({ level: "info", msg: "signed", agent: a.name, kind: v.kind, delegationHash: v.hash });
    return c.json({ signature, delegationHash: v.hash, kind: v.kind, realm: v.realm });
  });

  app.post("/agents/:agent/sign-hash", async (c) => {
    const a = agentOf(c);
    if (a instanceof Response) return a;
    const body = (await c.req.json().catch(() => undefined)) as { hash?: unknown } | undefined;
    const hash = typeof body?.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(body.hash) ? (body.hash as Hex) : undefined;
    if (!hash) return c.json({ error: "Send {hash} as a 0x-prefixed 32-byte hex string." }, 400);
    if (!a.kernelOwner)
      return refuseWith(c, a, "sign-hash", { ok: false, code: "not-kernel-owner", reason: "Only Kernel treasury owners may sign raw hashes; agents sign typed delegations." });
    if (!limiter(a.name).take(a.name)) return refuseWith(c, a, "sign-hash", { ok: false, code: "rate-limited", reason: "Too many signing requests from this key." });
    const signature = await deps.vault.withAccount(a.name, (acct) => acct.sign({ hash }));
    deps.store.audit({ agent: a.name, action: "sign-hash", outcome: "signed", code: null, reason: null, delegationHash: null, kind: "raw-hash" });
    log({ level: "info", msg: "signed raw hash", agent: a.name });
    return c.json({ signature });
  });

  // Narrow transaction signing for operational keys (guardian, ops relayer): exact contracts and functions, value and
  // gas caps (src/txpolicy.ts). Body: {agent, tx: {chainId, nonce, gasPrice, gas, to, value, data}} → {signedTx, hash}.
  app.post("/sign-tx", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { agent?: unknown; tx?: unknown } | undefined;
    const name = typeof body?.agent === "string" ? body.agent : "";
    const g = c.get("grant");
    const a = deps.vault.get(name);
    if (!a) return c.json({ error: `There's no key "${name}" in this signer.` }, 404);
    if (g.agents !== "*" && !g.agents.includes(name)) return c.json({ error: `This token can't use key "${name}".` }, 403);
    const refuse = (code: string, reason: string) => {
      deps.store.audit({ agent: a.name, action: "sign-tx", outcome: "refused", code, reason, delegationHash: null, kind: "tx" });
      log({ level: "warn", msg: "refused tx", agent: a.name, code, reason });
      deps.report?.({ agent: a.address, agentName: a.name, reason, code, source: "signer", kind: code === "bad-request" ? "error" : "denied", at: new Date().toISOString() });
      return c.json({ refused: true, code, reason }, 403);
    };
    const v = checkTx(policyFor(deps, a.name).tx, deps.env.chainId, body?.tx);
    if (!v.ok) return refuse(v.code, v.reason);
    if (!limiter(a.name).take(a.name)) return refuse("rate-limited", "Too many signing requests from this key.");
    const t = v.tx;
    const signedTx = await deps.vault.withAccount(a.name, (acct) =>
      acct.signTransaction({ type: "legacy", chainId: t.chainId, nonce: t.nonce, gasPrice: t.gasPrice, gas: t.gas, to: t.to, value: t.value, data: t.data }),
    );
    const hash = keccak256(signedTx);
    deps.store.audit({ agent: a.name, action: "sign-tx", outcome: "signed", code: null, reason: `${v.target} ${v.selector} nonce ${t.nonce}`, delegationHash: hash, kind: "tx" });
    log({ level: "info", msg: "signed tx", agent: a.name, to: t.to, selector: v.selector, nonce: t.nonce, hash });
    return c.json({ signedTx, hash });
  });

  app.post("/delegations", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { delegation?: unknown } | undefined;
    const p = wireDelegationSchema.safeParse(body?.delegation);
    if (!p.success) return c.json({ error: "Send {delegation} with delegate, delegator, authority, caveats, salt (decimal string) and signature." }, 400);
    const d = toDelegation(p.data);
    let valid = false;
    try {
      valid = await deps.verifyDelegation(d);
    } catch {
      return c.json({ error: "I couldn't check the delegation's signature on chain right now." }, 503);
    }
    if (!valid) return c.json({ error: "That delegation's signature isn't valid for its delegator." }, 422);
    const hash = deps.store.putDelegation(d, "registered");
    deps.store.audit({ agent: "-", action: "register", outcome: "registered", code: null, reason: null, delegationHash: hash, kind: null });
    return c.json({ hash });
  });

  app.get("/delegations/:hash", (c) => {
    const h = c.req.param("hash");
    if (!/^0x[0-9a-fA-F]{64}$/.test(h)) return c.json({ error: "Not a delegation hash." }, 400);
    const d = deps.store.getDelegation(h as Hex);
    return d ? c.json(json(d)) : c.json({ error: "Unknown delegation." }, 404);
  });

  app.get("/audit", (c) => {
    const g = c.get("grant");
    const agent = c.req.query("agent");
    if (g.agents !== "*" && (!agent || !g.agents.includes(agent))) return c.json({ error: "This token can only read its own agents' audit log (?agent=)." }, 403);
    return c.json(deps.store.auditLog({ agent, limit: Number(c.req.query("limit") ?? 100) }));
  });

  return app;
}

