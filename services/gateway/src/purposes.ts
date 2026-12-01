/**
 * Receipt purposes and lineage (additive). On the wire a receipt's purpose is a salted hash (PurposeTagEnforcer), so the
 * words come from what this gateway itself knows about the chain that paid:
 *   - a judge sandbox session in the authority chain → "Judge sandbox test payment";
 *   - a CFO single-use grant in the chain → the requesting agent's stated purpose (approvals store);
 *   - the transaction appearing in a recent showcase / red-team run → that run's step.
 * Otherwise null (the console then shows the tag). Lineage resolves each hop of the authority chain from the registry.
 */
import { describeDelegation, type QmContext } from "@quartermaster/sdk";
import type { Lineage, LineageHop, Receipt } from "@quartermaster/api";
import type { Labels } from "./labels";
import type { Registry, RegistryEntry } from "./registry";

export interface PurposeDeps {
  registry: Registry;
  /** Single-use grant hash (lowercase) → the agent's stated purpose. */
  approvalPurposes?: () => Map<string, string>;
  /** A recent run's note for a tx. */
  runNote?: (tx: string) => string | undefined;
}

export const SANDBOX_PURPOSE = "Judge sandbox test payment";
const SANDBOX_ROOT_LABEL = "Judge sandbox issuer";

export class PurposeBook {
  constructor(private readonly d: PurposeDeps) {}

  private isSandbox(e: RegistryEntry | undefined) {
    return Boolean(e && (e.source === "sandbox" || e.label === SANDBOX_ROOT_LABEL));
  }

  /** Purpose words for each receipt (same order), computed once per call. */
  describe(receipts: readonly Receipt[]): (string | null)[] {
    let approvals: Map<string, string> | undefined;
    return receipts.map((r) => {
      approvals ??= this.d.approvalPurposes?.() ?? new Map();
      for (const h of r.authorityChain) {
        const p = approvals.get(h.toLowerCase());
        if (p) return `One-time approval: ${p}`.slice(0, 200);
      }
      const note = r.tx ? this.d.runNote?.(r.tx) : undefined;
      if (note) return note;
      if (r.authorityChain.some((h) => this.isSandbox(this.d.registry.get(h as `0x${string}`)))) return SANDBOX_PURPOSE;
      return null;
    });
  }

  /** Each hop of `chain` (leaf first) as the registry knows it. */
  lineage(ctx: QmContext, labels: Labels, receiptId: string, chain: readonly string[]): Lineage {
    const hops: LineageHop[] = chain.map((hash, i) => {
      const e = this.d.registry.get(hash as `0x${string}`);
      const kind = e?.kind ?? (i === 0 && chain.length > 1 ? "leaf" : i === chain.length - 1 ? "root" : "grant");
      if (!e) return { hash, kind, known: false, delegator: null, delegatorLabel: null, delegate: null, delegateLabel: null, signature: null, caveats: [] };
      const d = e.delegation;
      let caveats: string[] = [];
      try {
        caveats = describeDelegation(ctx, d).map((l) => labels.annotate(l));
      } catch {
        caveats = [];
      }
      const sig = d.signature && d.signature !== "0x" && /^0x[0-9a-fA-F]+$/.test(d.signature) ? d.signature : null;
      return {
        hash,
        kind,
        known: true,
        delegator: d.delegator,
        delegatorLabel: labels.of(d.delegator),
        delegate: d.delegate,
        delegateLabel: e.label && i !== 0 ? e.label : labels.of(d.delegate),
        signature: sig,
        caveats,
      };
    });
    return { receiptId, hops };
  }
}
