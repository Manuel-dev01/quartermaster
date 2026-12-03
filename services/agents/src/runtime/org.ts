/**
 * The organisation the agents work in: chain context, treasury, signers per role and the spending policy.
 * Signers are anything implementing the SDK's `DelegateSigner` (castSigner over the qm-* testnet keystores today;
 * the isolated signer service later). Keys never enter this process or any LLM context.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, parseUnits, type Address } from "viem";
import { castSigner, createContext, type DelegateSigner, type PayeePolicy, type QmContext } from "@quartermaster/sdk";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

export type Role = "cfo" | "growth" | "research" | "translator" | "guardian" | "validator";

/** Default qm-* keystore per role. The validator defaults to qm-guardian (Acme's oversight key) until a qm-validator key exists. */
export const DEFAULT_KEYS: Record<Role, string> = {
  cfo: "qm-cfo",
  growth: "qm-agent-growth",
  research: "qm-agent-research",
  translator: "qm-agent-translator",
  guardian: "qm-guardian",
  validator: "qm-guardian",
};

export type SignerFactory = (role: Role) => DelegateSigner;

export const tusd = (s: string) => parseUnits(s, 6);

/**
 * The showcase story scaled to testnet: 1 story dollar = 0.01 tUSD8, so two unattended runs fit the G1 treasury.
 *   Growth: $50/week (cap and period), payees ERC-8004-verified with reputation ≥ 80, ≤ $2 per payment, month end.
 *   Research: $5/day, data vendors only, 24 h. Translator: $2 expense allowance plus a $3 escrowed fee.
 */
export interface Policy {
  payee: PayeePolicy;
  growth: { cap: bigint; period: bigint; periodSeconds: bigint; perPayment: bigint };
  research: { maxCap: bigint; maxHours: number; perPayment: bigint };
  hire: { maxAllowance: bigint; maxFee: bigint; deadlineSeconds: bigint; minResponse: number; hireable: bigint[] };
  /** Above an agent's per-payment limit (and up to this), a payment goes to the CFO's approval queue. */
  approvalMax: bigint;
  approvalTtlSeconds: number;
}

export function defaultPolicy(env: NodeJS.ProcessEnv = process.env): Policy {
  return {
    payee: { minScore: 80, minCount: 1n, maxAge: 0 },
    growth: { cap: tusd("0.50"), period: tusd("0.50"), periodSeconds: 7n * 86_400n, perPayment: tusd("0.02") },
    // Research's own auto-pay limit sits just under MarketData's 0.01 price, so a run exercises the CFO approval path.
    research: { maxCap: tusd("0.05"), maxHours: 24, perPayment: tusd(env.QM_RESEARCH_AUTO_LIMIT ?? "0.009") },
    hire: { maxAllowance: tusd("0.02"), maxFee: tusd("0.05"), deadlineSeconds: 2n * 3_600n, minResponse: 80, hireable: [3n] },
    approvalMax: tusd("0.05"),
    approvalTtlSeconds: 600,
  };
}

export interface Org {
  ctx: QmContext;
  repo: string;
  treasury: Address;
  facilitatorUrl: string;
  vendorsUrl: string;
  policy: Policy;
  signer: SignerFactory;
  /** deployments/<chain>.agents.json (ids, wallets) */
  agents: Record<string, { agentId: number; name: string; wallet: string }>;
  explorerTx(hash: string): string;
}

export interface OrgEnv {
  rpcUrl: string;
  facilitatorUrl: string;
  vendorsUrl: string;
  treasury: Address;
}

export function readOrgEnv(env: NodeJS.ProcessEnv = process.env): OrgEnv {
  const treasury = env.QM_TREASURY ?? JSON.parse(readFileSync(resolve(REPO, "docs/evidence/g1-44005-a.json"), "utf8")).treasury;
  return {
    rpcUrl: env.QM_RPC_URL ?? "http://127.0.0.1:8571",
    facilitatorUrl: (env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8411").replace(/\/$/, ""),
    vendorsUrl: (env.QM_VENDORS_URL ?? "http://127.0.0.1:4111").replace(/\/$/, ""),
    treasury: getAddress(treasury),
  };
}

/** Signers from keystore names (QM_KEY_<ROLE> overrides), cached per role. */
export function castSigners(repo = REPO, env: NodeJS.ProcessEnv = process.env): SignerFactory {
  const cache = new Map<string, DelegateSigner>();
  return (role) => {
    const name = env[`QM_KEY_${role.toUpperCase()}`] ?? DEFAULT_KEYS[role];
    let s = cache.get(name);
    if (!s) cache.set(name, (s = castSigner(name, repo)));
    return s;
  };
}

export async function loadOrg(o: Partial<OrgEnv> & { signer?: SignerFactory; policy?: Policy } = {}): Promise<Org> {
  const e = { ...readOrgEnv(), ...o };
  const deployments = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8"));
  const ctx = await createContext({ rpcUrl: e.rpcUrl, deployments });
  if (ctx.chainId !== 44005 && ctx.chainId !== 440050) throw new Error(`${e.rpcUrl} is chain ${ctx.chainId}, not Aevum (44005) or its local fork (440050).`);
  const agents = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.agents.json"), "utf8"));
  return {
    ctx,
    repo: REPO,
    treasury: e.treasury,
    facilitatorUrl: e.facilitatorUrl,
    vendorsUrl: e.vendorsUrl,
    policy: o.policy ?? defaultPolicy(),
    signer: o.signer ?? castSigners(),
    agents,
    explorerTx: (h) => (ctx.chainId === 44005 ? `https://explorer-test.qday.info/tx/${h}` : h),
  };
}
