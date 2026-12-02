/**
 * Payment rails for the judge sandbox. The live rail pays a real x402 vendor from the browser: it signs a single-use
 * erc7710 leaf with the ephemeral session key and sends it through the vendor's paywall to the facilitator, whose
 * relayer pays the gas. The simulated rail (mock mode) walks the same states with fixture texts.
 *
 * Payment parameters (payee, amount, asset) come only from the vendor's typed PaymentRequired. The break-it attempts
 * deliberately skip the SDK's client-side pre-checks so the refusal you see comes from the facilitator's simulation
 * of the chain, or from the vendor's replay protection, not from this page.
 */
import type { FinalityStage, Org, SandboxSession, Vendor } from "@quartermaster/api";
import {
  HEADER_PAYMENT_SIGNATURE,
  QM_EXTENSION,
  X402_VERSION,
  caveatArgs,
  createErc7710Payment,
  encodePaymentSignature,
  fetchWithPayment,
  readPaymentRequired,
  readPaymentResponse,
  selectRequirement,
  verifyResponseSchema,
  type Delegation,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type QmSettleExtension,
} from "@quartermaster/x402-aevum/browser";
import { getAddress, type Address, type Hex, type LocalAccount } from "viem";
import { explorerTx, plainError } from "./format";
import type { Transport } from "./transport";

export type Layer = "browser" | "vendor" | "facilitator" | "chain";

export type PayOutcome =
  | { ok: true; tx: Hex; explorerUrl: string | null; settlementId: string | null; body: unknown; amount: string }
  /** kind: refused = a rule said no (vendor, facilitator or chain); error = it couldn't be tried (network, relay, bad terms). */
  | { ok: false; kind: "refused" | "error"; reason: string; layer: Layer; code?: string };

export interface AttackOutcome {
  /** refused = the expected result; accepted = the attack worked (a bug); error = the attempt couldn't be made. */
  result: "refused" | "accepted" | "error";
  reason: string;
  layer: Layer;
  code?: string;
  tx?: string | null;
}

export interface SandboxRail {
  readonly mode: "live" | "simulated";
  pay(v: Vendor, onStage: (stage: FinalityStage, note?: string) => void): Promise<PayOutcome>;
  /** Pay a vendor that isn't in the verified set (ShadyData). */
  payUnverified(v: Vendor): Promise<AttackOutcome>;
  /** Sign a payment for `amount` (above the session cap) and ask the facilitator to verify it. */
  payOverCap(v: Vendor, amount: bigint): Promise<AttackOutcome>;
  /** Send the last successful payment's PAYMENT-SIGNATURE again. */
  replay(): Promise<AttackOutcome>;
  canReplay(): boolean;
  /** How the browser reached the vendors ("direct" or "proxy"), for the UI. */
  transportMode(): "direct" | "proxy" | null;
}

/** SandboxSession.chain entries are Delegation JSON with the bigint salt as a decimal string. */
export function parseDelegation(j: Record<string, unknown>): Delegation {
  const caveats = Array.isArray(j.caveats) ? (j.caveats as Record<string, unknown>[]) : [];
  return {
    delegate: getAddress(String(j.delegate)),
    delegator: getAddress(String(j.delegator)),
    authority: String(j.authority) as Hex,
    caveats: caveats.map((c) => ({ enforcer: getAddress(String(c.enforcer)), terms: String(c.terms ?? "0x") as Hex, args: String(c.args ?? "0x") as Hex })),
    salt: BigInt(String(j.salt)),
    signature: String(j.signature ?? "0x") as Hex,
  };
}

const ENFORCERS = ["ERC20TransferAmountEnforcer", "RedeemerEnforcer", "LimitedCallsEnforcer", "PurposeTagEnforcer", "CircuitBreakerEnforcer", "VerifiedPayeeEnforcer"] as const;
type EnforcerSet = Record<(typeof ENFORCERS)[number], Address>;

export function enforcersFrom(org: Org): EnforcerSet {
  const out: Partial<EnforcerSet> = {};
  for (const k of ENFORCERS) {
    const v = org.contracts[k];
    if (!v) throw new Error(`The gateway's org has no ${k} address, so the browser can't build a payment.`);
    out[k] = getAddress(v);
  }
  return out as EnforcerSet;
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return text || undefined;
  }
}
function errorText(body: unknown): string | undefined {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const k of ["errorMessage", "error", "message", "invalidMessage"]) if (typeof b[k] === "string") return b[k] as string;
  }
  return undefined;
}
/** "…(VerifiedPayeeEnforcer:payee-not-verified)" → "VerifiedPayeeEnforcer:payee-not-verified". */
export function reasonCode(reason: string): string | undefined {
  return reason.match(/\(([A-Za-z0-9]+(?::[a-z0-9-]+|\(\)))\)\s*$/)?.[1];
}

export interface LiveRailOptions {
  session: SandboxSession;
  org: Org;
  account: Pick<LocalAccount, "address" | "signTypedData">;
  transport: Transport;
}

export function createLiveRail(o: LiveRailOptions): SandboxRail {
  const parentChain = o.session.chain.map(parseDelegation);
  const deployment = enforcersFrom(o.org);
  let last: { url: string; header: string } | null = null;
  let lastMode: "direct" | "proxy" | null = null;

  const leafFor = async (
    pr: PaymentRequired,
    v: Vendor,
    override?: { amount: bigint },
  ): Promise<{ error: string } | { requirements: PaymentRequirements; payment: PaymentPayload }> => {
    const req = selectRequirement(pr, { methods: ["erc7710"] });
    if (!req) return { error: `${v.name} doesn't accept delegated (erc7710) payments.` };
    const requirements = override ? { ...req, amount: override.amount.toString() } : req;
    const hint = requirements.extra?.erc8004AgentId;
    const agentId = BigInt(typeof hint === "string" && /^\d+$/.test(hint) ? hint : v.agentId);
    const made = await createErc7710Payment({
      requirements,
      parentChain,
      leafSigner: o.account,
      deployment,
      argsByEnforcer: { [deployment.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(agentId) },
      resource: pr.resource,
    });
    return { requirements, payment: made.payment };
  };

  const payVendor = async (v: Vendor, onStage?: (s: FinalityStage, note?: string) => void): Promise<PayOutcome> => {
    let refusal: string | undefined;
    let header: string | undefined;
    let paid;
    try {
      paid = await fetchWithPayment(
        v.resourceUrl,
        {},
        {
          // each request gets 60 s at most, so a stalled vendor or facilitator can't hold the page forever
          fetch: (input, init) => o.transport.fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(60_000) }),
          pendingRetries: 30,
          pendingDelayMs: 2_000,
          pay: async (pr) => {
            const made = await leafFor(pr, v);
            if ("error" in made) {
              refusal = made.error;
              return undefined;
            }
            header = encodePaymentSignature(made.payment);
            return made.payment;
          },
          onStatus: (s) => {
            if (s.stage === "signed") {
              onStage?.("signed", "A single-use payment slice was signed with your session key.");
              onStage?.("submitted", "Sent to the vendor; the facilitator broadcasts it and pays the gas.");
            } else if (s.stage === "pending") onStage?.("submitted", "Waiting for the transaction to land in a block.");
          },
        },
      );
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      // After the signed payment went out, the outcome is unknown, not failed: don't invite a second payment.
      if (header)
        return { ok: false, kind: "error", reason: `${name === "TimeoutError" ? `${v.name} took too long to answer` : `The connection to ${v.name} dropped`} after your payment was sent. It may still settle: check the receipts before paying again.`, layer: "vendor" };
      if (name === "TimeoutError") return { ok: false, kind: "error", reason: `${v.name} didn't answer within 60 s. Nothing was paid; try again.`, layer: "vendor" };
      if (e instanceof TypeError) return { ok: false, kind: "error", reason: `Couldn't reach ${v.name} at ${new URL(v.resourceUrl).origin}. Nothing was paid.`, layer: "vendor" };
      return { ok: false, kind: "error", reason: `The payment couldn't be prepared: ${plainError(e)}`, layer: "browser" };
    } finally {
      lastMode = o.transport.modeFor(v.resourceUrl);
    }
    const body = await bodyOf(paid.response);
    if (!paid.payment) {
      if (refusal) return { ok: false, kind: "error", reason: refusal, layer: "browser" };
      if (paid.response.ok) return { ok: false, kind: "error", reason: `${v.name} didn't ask for a payment.`, layer: "vendor" };
      return { ok: false, kind: "error", reason: errorText(body) ?? `${v.name} answered ${paid.response.status}.`, layer: "vendor" };
    }
    const s = paid.settlement;
    if (paid.response.status !== 200 || !s?.success) {
      const reason = s?.errorMessage ?? errorText(body) ?? `${v.name} answered ${paid.response.status}.`;
      return { ok: false, kind: s || paid.response.status === 402 ? "refused" : "error", reason, layer: reasonCode(reason) ? "facilitator" : "vendor", code: reasonCode(reason) ?? s?.errorReason };
    }
    if (header) last = { url: v.resourceUrl, header };
    const ext = s.extensions?.[QM_EXTENSION] as QmSettleExtension | undefined;
    const tx = s.transaction as Hex;
    return {
      ok: true,
      tx,
      settlementId: s.settlementId ?? ext?.settlementId ?? null,
      explorerUrl: ext?.explorerUrl && o.org.explorer ? ext.explorerUrl : explorerTx(o.org.explorer, tx),
      body,
      amount: (paid.payment.accepted as { amount: string }).amount,
    };
  };

  return {
    mode: "live",
    transportMode: () => lastMode,
    canReplay: () => last !== null,
    pay: (v, onStage) => payVendor(v, onStage),
    async payUnverified(v) {
      const r = await payVendor(v);
      if (r.ok) return { result: "accepted", reason: `${v.name} was paid. That should never happen: report it.`, layer: "chain", tx: r.tx };
      return { result: r.kind, reason: r.reason, layer: r.layer, code: r.code };
    },
    async payOverCap(v, amount) {
      let res: Response;
      try {
        res = await o.transport.fetch(v.resourceUrl, {});
      } catch {
        return { result: "error", reason: `Couldn't reach ${v.name} to get its payment terms.`, layer: "vendor" };
      }
      const pr = res.status === 402 ? await readPaymentRequired(res) : undefined;
      if (!pr) return { result: "error", reason: `${v.name} didn't send x402 payment terms.`, layer: "vendor" };
      const made = await leafFor(pr, v, { amount });
      if ("error" in made) return { result: "error", reason: made.error, layer: "browser" };
      let vr: Response;
      try {
        vr = await o.transport.fetch(`${o.session.facilitatorUrl.replace(/\/+$/, "")}/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ x402Version: X402_VERSION, paymentPayload: made.payment, paymentRequirements: made.requirements }),
        });
      } catch {
        return { result: "error", reason: "Couldn't reach the facilitator to check the payment.", layer: "facilitator" };
      }
      const parsed = verifyResponseSchema.safeParse(await bodyOf(vr));
      if (!parsed.success) return { result: "error", reason: `The facilitator answered ${vr.status} with something unexpected.`, layer: "facilitator" };
      if (parsed.data.isValid) return { result: "accepted", reason: "The facilitator accepted a payment above the cap. That should never happen: report it.", layer: "facilitator" };
      const reason = parsed.data.invalidMessage ?? parsed.data.invalidReason ?? "The facilitator refused the payment.";
      return { result: "refused", reason, layer: "facilitator", code: reasonCode(reason) ?? parsed.data.invalidReason };
    },
    async replay() {
      if (!last) return { result: "error", reason: "Make one real payment first; then you can try to replay it.", layer: "browser" };
      let res: Response;
      try {
        res = await o.transport.fetch(last.url, { headers: { [HEADER_PAYMENT_SIGNATURE]: last.header } });
      } catch {
        return { result: "error", reason: "Couldn't reach the vendor.", layer: "vendor" };
      }
      const s = readPaymentResponse(res);
      const body = await bodyOf(res);
      if (res.status === 200 && s?.success !== false) return { result: "accepted", reason: "The vendor delivered again for the same payment. That should never happen: report it.", layer: "vendor" };
      const reason = s?.errorMessage ?? errorText(body) ?? `The vendor refused it (HTTP ${res.status}).`;
      return { result: s || res.status === 402 ? "refused" : "error", reason, layer: "vendor", code: s?.errorReason };
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randHex32 = (): Hex => {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;
};

/** Mock-mode rail: same states and refusal texts as the live rail (taken from the real Aevum runs), no network. */
export function createSimulatedRail(o: { explorer: string | null; speed?: number }): SandboxRail {
  const k = o.speed ?? 1;
  let paidOnce = false;
  return {
    mode: "simulated",
    transportMode: () => null,
    canReplay: () => paidOnce,
    async pay(v, onStage) {
      if (!v.verified) {
        await sleep(700 * k);
        return { ok: false, kind: "refused", reason: "The payee isn't on the verified payee list for this budget. (VerifiedPayeeEnforcer:payee-not-verified)", layer: "facilitator", code: "VerifiedPayeeEnforcer:payee-not-verified" };
      }
      await sleep(350 * k);
      onStage("signed", "A single-use payment slice was signed with your session key.");
      await sleep(300 * k);
      onStage("submitted", "Sent to the vendor; the facilitator broadcasts it and pays the gas.");
      await sleep(1_100 * k);
      paidOnce = true;
      const tx = randHex32();
      return { ok: true, tx, settlementId: `erc7710:${randHex32()}`, explorerUrl: explorerTx(o.explorer, tx), body: { vendor: v.name, note: "simulated delivery (mock mode)" }, amount: String(Math.round(Number(v.price) * 1e6)) };
    },
    async payUnverified() {
      await sleep(800 * k);
      return { result: "refused", reason: "The payee isn't on the verified payee list for this budget. (VerifiedPayeeEnforcer:payee-not-verified)", layer: "facilitator", code: "VerifiedPayeeEnforcer:payee-not-verified" };
    },
    async payOverCap() {
      await sleep(800 * k);
      return { result: "refused", reason: "This payment would exceed a spending cap in the delegation chain. (ERC20TransferAmountEnforcer:allowance-exceeded)", layer: "facilitator", code: "ERC20TransferAmountEnforcer:allowance-exceeded" };
    },
    async replay() {
      await sleep(500 * k);
      if (!paidOnce) return { result: "error", reason: "Make one real payment first; then you can try to replay it.", layer: "browser" };
      return { result: "refused", reason: "This payment has already been used for an earlier request. Replays are rejected; make a new payment.", layer: "vendor", code: "invalid_exact_evm_payload_delegation_used" };
    },
  };
}
