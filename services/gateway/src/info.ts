/** Read routes that proxy or assemble: health, org, vendors (catalog + ERC-8004 check), alerts, settlements. */
import { readFileSync } from "node:fs";
import { erc20Abi, getAddress, isAddress, type Address } from "viem";
import { checkPayeeAgent, payeeScore, type PayeePolicy, type QmContext } from "@quartermaster/sdk";
import { TUSD8 } from "@quartermaster/x402-aevum";
import type { Alert, Health, Org, Settlement, Vendor, VendorReputation } from "@quartermaster/api";
import type { Labels } from "./labels";
import type { SignerHub } from "./signers";
import { HttpError, UpstreamError, fetchJson, txUrl } from "./util";

export interface InfoDeps {
  ctx: QmContext;
  treasury: Address;
  labels: Labels;
  signers: SignerHub;
  payeePolicy: PayeePolicy;
  deploymentsFile: string;
  agentsFile: string;
  facilitatorUrl: string;
  facilitatorPublicUrl: string;
  vendorsUrl: string;
  indexerUrl?: string;
  receiptsUrl?: string;
  watchtowerUrl?: string;
  watchtowerToken?: string;
  /** tx URL prefix; null on chains without an explorer (the local fork). */
  explorerTx: string | null;
  cfoAddress?: Address;
  guardianAddress?: Address;
  /** How long a vendor's registry score is cached (default 60 s). */
  reputationCacheMs?: number;
}

interface VendorCard {
  name: string;
  agentId: string;
  payTo: string;
  resource: { url: string; price: string; description: string };
}

interface WatchtowerAlert {
  id: string;
  createdAt: string;
  realm: string;
  agent?: string;
  agentName?: string;
  action: "quarantineAgent" | "tripDelegation" | "none";
  message: string;
  txHash?: string;
}

const ok = async (url: string) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4_000) });
    return r.ok;
  } catch {
    return false;
  }
};

export class InfoService {
  private cached = new Map<string, { at: number; v: unknown }>();
  constructor(private readonly d: InfoDeps) {}

  private async memo<T>(key: string, ms: number, fn: () => Promise<T>): Promise<T> {
    const c = this.cached.get(key);
    if (c && Date.now() - c.at < ms) return c.v as T;
    const v = await fn();
    this.cached.set(key, { at: Date.now(), v });
    return v;
  }

  health(): Promise<Health> {
    return this.memo("health", 5_000, async () => {
      const d = this.d;
      const [rpc, facilitator, vendors, indexer, receipts, watchtower, signer] = await Promise.all([
        d.ctx.client.getBlockNumber().then(() => true, () => false),
        ok(`${d.facilitatorUrl}/health`),
        ok(`${d.vendorsUrl}/health`),
        d.indexerUrl ? ok(`${d.indexerUrl}/health`) : Promise.resolve(false),
        d.receiptsUrl ? ok(`${d.receiptsUrl}/health`) : Promise.resolve(false),
        d.watchtowerUrl ? ok(`${d.watchtowerUrl}/health`) : Promise.resolve(false),
        d.signers.url ? ok(`${d.signers.url}/health`) : Promise.resolve(false),
      ]);
      return { ok: rpc && facilitator && vendors, chainId: d.ctx.chainId, services: { rpc, facilitator, vendors, indexer, receipts, watchtower, signer } };
    });
  }

  private async keyAddress(role: "cfo" | "guardian", fallback?: Address): Promise<Address> {
    try {
      return (await this.d.signers.get(role)).address;
    } catch (e) {
      if (fallback) return fallback;
      throw e instanceof HttpError ? e : new HttpError(503, `The ${role} key isn't available.`);
    }
  }

  org(): Promise<Org> {
    return this.memo("org", 10_000, async () => {
      const d = this.d;
      const deployments = JSON.parse(readFileSync(d.deploymentsFile, "utf8")) as Record<string, unknown>;
      const contracts: Record<string, Address> = {};
      for (const [k, v] of Object.entries(deployments)) if (typeof v === "string" && isAddress(v, { strict: false })) contracts[k] = getAddress(v);
      const [balance, fac, cfo, guardian, keys] = await Promise.all([
        d.ctx.client.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [d.treasury] }),
        fetchJson<{ relayer?: string; relayerGasWei?: string | null }>("facilitator", `${d.facilitatorUrl}/health`).catch(() => ({}) as { relayer?: string; relayerGasWei?: string | null }),
        this.keyAddress("cfo", d.cfoAddress),
        this.keyAddress("guardian", d.guardianAddress),
        d.signers.list(),
      ]);
      const agents: Org["agents"] = [];
      try {
        const f = JSON.parse(readFileSync(d.agentsFile, "utf8")) as Record<string, unknown>;
        for (const [key, v] of Object.entries(f)) {
          if (!v || typeof v !== "object" || !("wallet" in v)) continue;
          const a = v as { name: string; wallet: string; agentId: number };
          agents.push({ name: a.name, role: key === "acme" ? "buyer org" : key === "translator" ? "external agent" : key === "shadydata" ? "vendor (red team)" : "vendor", address: getAddress(a.wallet), agentId: String(a.agentId) });
        }
      } catch {
        /* no agents file: vendors are still listed from the catalog */
      }
      for (const k of keys) agents.push({ name: k.name, role: "gateway key", address: getAddress(k.address), agentId: null });
      return {
        chainId: d.ctx.chainId,
        network: `eip155:${d.ctx.chainId}`,
        explorer: d.explorerTx,
        ...(d.explorerTx ? {} : { explorerNote: "This chain has no block explorer (a local fork of Aevum), so transaction links are null." }),
        treasury: d.treasury,
        treasuryBalance: balance.toString(),
        cfo,
        guardian,
        facilitator: {
          url: d.facilitatorPublicUrl,
          relayer: fac.relayer && isAddress(fac.relayer, { strict: false }) ? getAddress(fac.relayer) : "0x0000000000000000000000000000000000000000",
          relayerGasWei: fac.relayerGasWei && /^\d+$/.test(fac.relayerGasWei) ? fac.relayerGasWei : null,
        },
        contracts,
        agents,
      };
    });
  }

  vendors(): Promise<Vendor[]> {
    return this.memo("vendors", 30_000, async () => {
      const cat = await fetchJson<{ vendors: VendorCard[] }>("vendors service", `${this.d.vendorsUrl}/`);
      return Promise.all(
        cat.vendors.map(async (v): Promise<Vendor> => {
          // The vendor's segment is the one just before the resource (`/marketdata/report` locally,
          // `/vendors/marketdata/report` behind the edge proxy); the first segment would be the proxy prefix.
          const key = new URL(v.resource.url).pathname.split("/").filter(Boolean).at(-2) ?? v.name.toLowerCase();
          const [check, reputation] = await Promise.all([
            checkPayeeAgent(this.d.ctx, getAddress(v.payTo), BigInt(v.agentId), this.d.payeePolicy).catch(() => ({ ok: false as const, reason: "The ERC-8004 registry couldn't be read right now." })),
            this.reputation(v.agentId),
          ]);
          return {
            key,
            name: v.name,
            agentId: v.agentId,
            payTo: getAddress(v.payTo),
            verified: check.ok,
            verifiedReason: check.ok ? null : check.reason,
            resourceUrl: v.resource.url,
            price: v.resource.price,
            description: v.resource.description,
            reputation,
          };
        }),
      );
    });
  }

  /**
   * The VerifiedPayeeRegistry's cached score for an agent (`scores(agentId)`), cached here ~60 s. null when the agent
   * has never been scored, or when the registry can't be read (the vendors list still answers).
   */
  async reputation(agentId: string): Promise<VendorReputation | null> {
    if (!/^\d+$/.test(agentId)) return null;
    return this.memo(`rep:${agentId}`, this.d.reputationCacheMs ?? 60_000, () => payeeScore(this.d.ctx, BigInt(agentId))).catch(() => null);
  }

  async alerts(): Promise<Alert[]> {
    const d = this.d;
    if (!d.watchtowerUrl || !d.watchtowerToken) throw new UpstreamError("watchtower", "The watchtower isn't configured on this gateway (QM_WATCHTOWER_URL, QM_WATCHTOWER_TOKEN_FILE).", 503);
    const rows = await fetchJson<WatchtowerAlert[]>("watchtower", `${d.watchtowerUrl}/alerts?realm=${d.treasury}&limit=200`, { headers: { authorization: `Bearer ${d.watchtowerToken}` } });
    return rows.map((a) => {
      const agent = getAddress(a.agent ?? a.realm);
      const tx = a.txHash && /^0x[0-9a-fA-F]{64}$/.test(a.txHash) ? a.txHash : null;
      return {
        id: a.id,
        agent,
        agentLabel: a.agentName ?? (a.agent ? d.labels.of(agent) : "the treasury"),
        reason: a.message,
        action: a.action === "quarantineAgent" ? "quarantine" : a.action === "tripDelegation" ? "trip" : "none",
        tx,
        explorerUrl: txUrl(d.explorerTx, tx),
        at: a.createdAt,
      };
    });
  }

  async settlement(id: string): Promise<Settlement> {
    if (id.length > 200) throw new HttpError(400, "That isn't a settlement id.");
    const s = await fetchJson<{ id: string; status: string; finality: string | null; transaction: string | null; explorerUrl: string | null; errorMessage: string | null }>(
      "facilitator",
      `${this.d.facilitatorUrl}/settlements/${encodeURIComponent(id)}`,
    ).catch((e: unknown) => {
      if (e instanceof UpstreamError && e.status === 404) throw new HttpError(404, "There's no settlement with that id.");
      throw e;
    });
    const fin = s.finality && ["sequenced", "virtual", "verified"].includes(s.finality) ? (s.finality as Settlement["finality"]) : null;
    return { id: s.id, status: s.status, finality: fin, transaction: s.transaction ?? null, explorerUrl: this.d.explorerTx ? (s.explorerUrl ?? txUrl(this.d.explorerTx, s.transaction)) : null, errorMessage: s.errorMessage ?? null };
  }
}
