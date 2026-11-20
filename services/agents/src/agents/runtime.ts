/**
 * What every agent in a run shares, and the per-agent identity. The SDK calls go through `SdkPort` so unit tests can
 * stub the chain; the real one is `liveSdk`.
 */
import type OpenAI from "openai";
import type { Address, Hex } from "viem";
import {
  checkPayee,
  getBudget,
  payX402,
  payX402Approved,
  redelegate,
  type Budget,
  type DelegateSigner,
  type PayResult,
  type QmContext,
} from "@quartermaster/sdk";
import { readPaymentRequired, selectRequirement, type Delegation, type PaymentRequirements } from "@quartermaster/x402-aevum";
import type { ApprovalStore } from "../approvals/store.js";
import type { Extraction } from "../llm/index.js";
import type { CatalogEntry } from "../runtime/catalog.js";
import type { Artifacts, Journal } from "../runtime/journal.js";
import type { Org } from "../runtime/org.js";
import type { TxSender } from "../runtime/tx.js";
import type { Watchtower } from "../runtime/watchtower.js";

export type Quote =
  | { ok: true; requirement: PaymentRequirements; amount: bigint; payTo: Address; resource?: string }
  | { ok: false; reason: string };

export interface SdkPort {
  getBudget(ctx: QmContext, chain: Delegation[]): Promise<Budget>;
  checkPayee: typeof checkPayee;
  payX402: typeof payX402;
  payX402Approved: typeof payX402Approved;
  redelegate: typeof redelegate;
  /** Read the seller's typed PaymentRequired without paying. */
  quote(ctx: QmContext, url: string): Promise<Quote>;
}

export const liveSdk: SdkPort = {
  getBudget: (ctx, chain) => getBudget(ctx, chain),
  checkPayee,
  payX402,
  payX402Approved,
  redelegate,
  async quote(ctx, url) {
    let res: Response;
    try {
      res = await fetch(url);
    } catch {
      return { ok: false, reason: `Couldn't reach ${new URL(url).host}.` };
    }
    if (res.status !== 402) return { ok: false, reason: `The resource answered HTTP ${res.status} instead of asking for payment.` };
    const pr = await readPaymentRequired(res);
    const requirement = pr && selectRequirement(pr, { network: `eip155:${ctx.chainId}`, methods: ["erc7710"] });
    if (!requirement) return { ok: false, reason: "The seller doesn't accept delegated (erc7710) tUSD8 payments on this network." };
    return { ok: true, requirement, amount: BigInt(requirement.amount), payTo: requirement.payTo as Address, resource: pr?.resource?.url };
  },
};

export interface Runtime {
  org: Org;
  llm: OpenAI;
  journal: Journal;
  artifacts: Artifacts;
  approvals: ApprovalStore;
  /** How long a tool waits for the CFO before reporting "pending approval". */
  approvalWaitMs: number;
  watchtower: Watchtower;
  tx: TxSender;
  catalog: CatalogEntry[];
  sdk: SdkPort;
  extract(actor: string, vendor: string, body: string): Promise<Extraction>;
  /** Model settings per role (overridable by env). */
  models: { planner: { model: string; effort: string }; worker: { model: string; effort: string } };
}

export interface PaidItem {
  vendor: string;
  amount: bigint;
  tx: Hex;
  artifactId: string;
  approval?: string;
}

export interface Agent {
  name: string;
  /** Acme's own agents can ask the CFO; an external contractor can't. */
  org: "acme" | "external";
  signer: DelegateSigner;
  /** Its authority: [own delegation, …, root]. */
  chain: Delegation[];
  /** Catalog keys it may buy from. */
  vendors: string[];
  /** Auto-pay limit per payment (atomic tUSD8). */
  perPayment: bigint;
  payments: PaidItem[];
  report?: { summary: string; findings: string[] };
}
