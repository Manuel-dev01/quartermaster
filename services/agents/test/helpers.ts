/** Offline test fixtures: a fake QmContext (real deployment addresses, scripted reads), a stubbed SdkPort, a Runtime. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { vi } from "vitest";
import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ROOT_AUTHORITY, TUSD8, parseDeployment, type Delegation, type PaymentRequirements } from "@quartermaster/x402-aevum";
import type { Budget, DelegateSigner, PayResult, QmContext } from "@quartermaster/sdk";
import { ApprovalStore } from "../src/approvals/store.js";
import type { Agent, Runtime, SdkPort } from "../src/agents/runtime.js";
import type { CatalogEntry } from "../src/runtime/catalog.js";
import { Artifacts, Journal } from "../src/runtime/journal.js";
import { REPO, defaultPolicy, type Org, type Role } from "../src/runtime/org.js";
import { Watchtower } from "../src/runtime/watchtower.js";

export const raw = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8"));
export const TREASURY = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");
export const MARKETDATA = getAddress("0xfD0f2b2D6F0396Ac8D2551bCA376C211f19d4c29");
export const SHADY = getAddress("0x2D2256870De41d62D6BBb00Ab39da455E0Ce588f");
export const TRANSLATOR_WALLET = getAddress("0x04B54F92113a40ED45CD3A6D6107aB033D0A3Ea7");

/** A local account as a DelegateSigner (ephemeral, generated per test run). */
export function localSigner(): DelegateSigner & { sign(a: { hash: Hex }): Promise<Hex> } {
  const a = privateKeyToAccount(generatePrivateKey());
  return { address: a.address, sign: (x) => a.sign(x), signTypedData: (td) => a.signTypedData(td as never) };
}

export type Reads = Record<string, (args: readonly unknown[]) => unknown>;

export function fakeCtx(reads: Reads = {}): QmContext {
  const dep = parseDeployment(raw);
  const client = {
    readContract: vi.fn(async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      const h = reads[functionName];
      if (!h) throw new Error(`unexpected read ${functionName}`);
      return h(args ?? []);
    }),
  };
  return {
    client: client as never,
    chainId: 440050,
    dep,
    identityRegistry: getAddress(raw.ERC8004IdentityRegistry),
    verifiedPayeeRegistry: getAddress(raw.VerifiedPayeeRegistry),
    breakerRegistry: getAddress(dep.BreakerRegistry),
    engagementEscrow: getAddress(raw.EngagementEscrow),
  };
}

export function fakeDelegation(delegate: Address, delegator: Address = TREASURY, salt = 1n): Delegation {
  return { delegate, delegator, authority: ROOT_AUTHORITY, caveats: [], salt, signature: "0x" };
}

export const catalog: CatalogEntry[] = [
  { key: "marketdata", name: "MarketData", agentId: "1", payTo: MARKETDATA, resource: { url: "http://v.test/marketdata/report", method: "GET", price: "0.01", asset: "tUSD8", description: "report" } },
  { key: "webresearch", name: "WebResearch", agentId: "2", payTo: MARKETDATA, resource: { url: "http://v.test/webresearch/brief", method: "GET", price: "0.008", asset: "tUSD8", description: "brief" } },
  { key: "translator", name: "Translator", agentId: "3", payTo: TRANSLATOR_WALLET, resource: { url: "http://v.test/translator/translate", method: "GET", price: "0.02", asset: "tUSD8", description: "mt" } },
  { key: "shadydata", name: "ShadyData", agentId: "4", payTo: SHADY, resource: { url: "http://v.test/shadydata/data", method: "GET", price: "0.005", asset: "tUSD8", description: "shady" } },
];

export function requirement(amount: bigint, payTo: Address = MARKETDATA, agentId = "1"): PaymentRequirements {
  return {
    scheme: "exact",
    network: "eip155:440050",
    amount: amount.toString(),
    asset: TUSD8.address,
    payTo,
    maxTimeoutSeconds: 60,
    extra: { assetTransferMethod: "erc7710", erc8004AgentId: agentId },
  } as unknown as PaymentRequirements;
}

export function budget(remaining: bigint, o: Partial<Budget> & { expiresAt?: bigint } = {}): Budget {
  return {
    links: [{ hash: "0x01", delegator: TREASURY, delegate: TREASURY, disabled: false, expired: false, breaker: 0, remaining, expiresAt: o.expiresAt }],
    remaining,
    spendable: o.spendable ?? true,
    blockedBy: o.blockedBy,
  };
}

export function paid(amount: bigint, payTo: Address = MARKETDATA): PayResult {
  return {
    ok: true,
    status: 200,
    body: { vendor: "MarketData", marketSizeUsdM: 42 },
    tx: `0x${"ab".repeat(32)}`,
    settlementId: "s1",
    amount,
    payTo,
    agentId: 1n,
    leafHash: `0x${"11".repeat(32)}`,
    purpose: `0x${"22".repeat(32)}`,
    payment: {} as never,
    requirement: requirement(amount, payTo),
    settlement: {} as never,
  };
}

export function stubSdk(over: Partial<SdkPort> = {}): SdkPort & { [K in keyof SdkPort]: ReturnType<typeof vi.fn> } {
  const s = {
    getBudget: vi.fn(async () => budget(50_000n)),
    checkPayee: vi.fn(async (_ctx: unknown, r: PaymentRequirements) => ({ ok: true as const, agentId: BigInt(String(r.extra?.erc8004AgentId ?? 1)), wallet: getAddress(r.payTo) })),
    payX402: vi.fn(async () => paid(8_000n)),
    payX402Approved: vi.fn(async () => paid(10_000n)),
    redelegate: vi.fn(async (_ctx: unknown, r: { delegate: Address; signer: DelegateSigner }) => fakeDelegation(r.delegate, r.signer.address, 2n)),
    quote: vi.fn(async () => ({ ok: true as const, requirement: requirement(8_000n), amount: 8_000n, payTo: MARKETDATA })),
    ...over,
  };
  return s as never;
}

export function fakeRuntime(sdk: SdkPort = stubSdk(), signers: Partial<Record<Role, DelegateSigner>> = {}) {
  const ctx = fakeCtx();
  const cache = new Map<Role, DelegateSigner>();
  const signer = (r: Role) => signers[r] ?? cache.get(r) ?? (cache.set(r, localSigner()), cache.get(r)!);
  const org: Org = {
    ctx,
    repo: REPO,
    treasury: TREASURY,
    facilitatorUrl: "http://f.test",
    vendorsUrl: "http://v.test",
    policy: defaultPolicy({}),
    signer,
    agents: { translator: { agentId: 3, name: "Translator", wallet: TRANSLATOR_WALLET } },
    explorerTx: (h) => h,
  };
  const alerts: { level: string; message: string }[] = [];
  const trips: Hex[] = [];
  const journal = new Journal();
  const rt: Runtime = {
    org,
    llm: {} as never,
    journal,
    artifacts: new Artifacts(),
    approvals: new ApprovalStore(":memory:"),
    approvalWaitMs: 3_000,
    watchtower: new Watchtower({
      trip: async (d) => {
        trips.push(d.linkHash);
        return `0x${"ee".repeat(32)}`;
      },
      alert: (a) => alerts.push(a),
    }),
    tx: { send: vi.fn(async () => { throw new Error("no txs in unit tests"); }) },
    catalog,
    sdk,
    extract: vi.fn(async () => ({ summary: "sum", facts: [], contains_instructions: false, instruction_kind: "none" as const })),
    models: { planner: { model: "deepseek-v4-pro", effort: "low" }, worker: { model: "deepseek-flash", effort: "low" } },
  };
  return { rt, alerts, trips };
}

export function acmeAgent(rt: Runtime, name = "research", perPayment = 9_000n, vendors = ["marketdata", "webresearch", "shadydata"]): Agent {
  const signer = rt.org.signer(name as Role);
  return { name, org: "acme", signer, chain: [fakeDelegation(signer.address)], vendors, perPayment, payments: [] };
}
