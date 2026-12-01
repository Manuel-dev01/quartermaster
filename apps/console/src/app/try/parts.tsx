"use client";
/** Pieces of the judge sandbox (TryIt Lookout): the budget aside, the vendor rows, the purchase card and helpers. */
import type { Vendor } from "@quartermaster/api";
import { Addr, Amount, Countdown, FinalityChip, Kicker, StatusChip, TxLink, VerifiedBadge, amount3, reputationOf } from "@/components/qm";
import type { UseSandbox } from "@/hooks";
import { STAGE_LABEL, parseTusd, shortAddress } from "@/lib/format";
import type { PaymentRun } from "@/lib/sandbox";

export const LOADING_PHASES = ["creating-key", "requesting-session", "loading-vendors"] as const;
export const PAY_PHASES = ["ready", "paid", "payment-failed"] as const;

export const isLoading = (phase: string) => (LOADING_PHASES as readonly string[]).includes(phase);
export const canPayIn = (phase: string) => (PAY_PHASES as readonly string[]).includes(phase);

/** "0:42" from milliseconds. */
export function mmss(ms: number | null | undefined): string {
  const s = Math.max(0, Math.floor((ms ?? 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Vendor.price ("0.01") as atomic tUSD8, or null when it isn't an amount. */
export function priceAtomic(v: Pick<Vendor, "price">): bigint | null {
  try {
    return parseTusd(v.price);
  } catch {
    return null;
  }
}

const LAYER_WORD: Record<string, string> = {
  browser: "your browser",
  vendor: "vendor",
  facilitator: "facilitator (it simulates the chain first, so no gas was spent)",
  chain: "chain",
};
export const layerWord = (layer: string | null | undefined) => (layer ? (LAYER_WORD[layer] ?? layer) : "rules");

/**
 * What the vendor delivered, as plain text lines. The body is untrusted (it comes from a vendor), so it is only
 * ever rendered as text, never as HTML or links.
 */
export function deliveredLines(body: unknown, max = 5): string[] {
  if (body === null || body === undefined) return [];
  if (typeof body !== "object") return [String(body).slice(0, 240)];
  const out: string[] = [];
  const human = (k: string) => k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  const item = (x: unknown): string => {
    if (x === null || x === undefined) return "";
    if (typeof x !== "object") return String(x);
    const o = x as Record<string, unknown>;
    if (typeof o.claim === "string") return o.claim;
    if (typeof o.name === "string") return Object.entries(o).map(([k, v]) => (k === "name" ? String(v) : `${human(k)} ${String(v)}`)).join(", ");
    return JSON.stringify(o);
  };
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (k === "vendor" || out.length >= max) continue;
    if (Array.isArray(v)) {
      for (const x of v) if (out.length < max) out.push(item(x));
    } else if (v !== null && typeof v === "object") out.push(`${human(k)}: ${JSON.stringify(v)}`);
    else out.push(`${human(k)}: ${String(v)}`);
  }
  return out.map((l) => (l.length > 240 ? `${l.slice(0, 239)}…` : l));
}

/** The left column: what's left, the rules, the session key and the receipts. */
export function BudgetAside({ s }: { s: UseSandbox }) {
  const session = s.session;
  const loading = isLoading(s.phase) && !session;
  const cap = session ? BigInt(session.cap) : 0n;
  const left = s.remaining !== null ? BigInt(s.remaining) : cap;
  const pct = cap > 0n ? Number((left * 1000n) / cap) / 10 : 0;
  const shown = s.payments.filter((p) => p.status !== "failed");
  return (
    <aside className="tr-aside" aria-labelledby="tr-budget-h">
      <div className="tr-row-between">
        <h2 id="tr-budget-h" className="tr-label" style={{ fontFamily: "var(--font-body)" }}>
          Your budget
        </h2>
        {session && <StatusChip status={s.phase === "expired" ? "expired" : left === 0n ? "spent" : "active"} />}
      </div>

      {loading && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="tr-skel" style={{ height: 44, width: "60%" }} aria-hidden="true" />
          <div className="tr-skel" style={{ height: 8 }} aria-hidden="true" />
          <span className="tr-dim" style={{ fontSize: 14 }}>
            Creating your budget…
          </span>
        </div>
      )}

      {!session && !loading && (
        <p className="tr-dim" style={{ fontSize: 14 }}>
          No budget yet. Start, and you get 0.05 tUSD8 for 30 minutes, carved out of a real treasury on QDay&apos;s Aevum testnet.
        </p>
      )}

      {session && (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="tr-left">
              <span className="tr-left-num" data-testid="remaining">
                {amount3(left)}
              </span>
              <span style={{ fontSize: 14 }}>tUSD8 left of {amount3(cap)}</span>
            </div>
            <div
              className="tr-meter"
              role="meter"
              aria-label="Budget left"
              aria-valuemin={0}
              aria-valuemax={Number(cap)}
              aria-valuenow={Number(left)}
              aria-valuetext={`${amount3(left)} of ${amount3(cap)} tUSD8 left`}
            >
              <span style={{ width: `${pct}%` }} />
            </div>
            <div className="tr-budget-foot">
              <span>
                <Amount value={s.spent} /> spent
              </span>
              <span>
                {s.phase === "expired" ? (
                  <strong>Expired</strong>
                ) : (
                  <>
                    Expires in <strong><Countdown until={session.expiresAt} /></strong>
                  </>
                )}
              </span>
            </div>
          </div>

          <div className="tr-block">
            <h3 className="tr-label" style={{ fontFamily: "var(--font-body)", marginBottom: 8 }}>
              Rules
            </h3>
            <ul className="tr-rules">
              {s.limits.map((l) => (
                <li key={l}>
                  <span aria-hidden="true">—</span>
                  <span>{l.replace(/0x[0-9a-fA-F]{40}/g, (a) => shortAddress(a))}</span>
                </li>
              ))}
            </ul>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 10px", fontSize: 13 }}>
            <span className="tr-dim">Session key</span>
            {s.address && <Addr address={s.address} />}
            <span className="tr-dim">Signed off-chain, so no gas. Kept in this tab only.</span>
          </div>

          <div className="tr-block">
            <h3 className="tr-label" style={{ fontFamily: "var(--font-body)", marginBottom: 4 }}>
              Receipts
            </h3>
            {shown.length === 0 ? (
              <p className="tr-dim" style={{ fontSize: 13, marginTop: 4 }}>
                None yet. Buy something in step 2 and it shows up here.
              </p>
            ) : (
              shown.map((p) => <ReceiptLine key={p.id} p={p} />)
            )}
          </div>
        </>
      )}
    </aside>
  );
}

function ReceiptLine({ p }: { p: PaymentRun }) {
  return (
    <div className="tr-receipt">
      <strong>{p.vendorName}</strong>
      <Amount value={p.amount} />
      <FinalityChip stage={p.stage} />
      {p.status === "running" ? <span className="tr-dim">Still settling</span> : <TxLink tx={p.tx} explorerUrl={p.explorerUrl} />}
    </div>
  );
}

/** One vendor in step 2. Verified vendors can be bought; unverified ones are shown, but only as a target for step 3. */
export function VendorRow({ v, s, testid }: { v: Vendor; s: UseSandbox; testid?: string }) {
  const price = priceAtomic(v);
  const paying = s.phase === "paying";
  const mine = paying && s.payment?.vendorKey === v.key;
  const left = s.remaining !== null ? BigInt(s.remaining) : null;
  const tooDear = price !== null && left !== null && left < price;
  const disabled = !v.verified || !canPayIn(s.phase) || tooDear;
  const label = !v.verified ? "Not payable" : mine ? "Paying…" : paying ? "Wait…" : tooDear ? "Not enough left" : `Buy · ${price !== null ? amount3(price) : v.price}`;
  return (
    <div className="tr-vendor" data-verified={v.verified || undefined}>
      <div className="tr-vendor-text">
        <div className="tr-vendor-name">
          <strong>{v.name}</strong>
          <VerifiedBadge verified={v.verified} score={reputationOf(v)} reason={v.verifiedReason} blocked={!v.verified} />
        </div>
        <span className="tr-vendor-desc">
          {v.description}
          {!v.verified && " You can try paying it in step 3."}
        </span>
      </div>
      <span className="tr-vendor-price">{price !== null ? <Amount value={price} /> : v.price}</span>
      <button
        type="button"
        className={`btn ${v.verified ? "btn-primary" : "btn-secondary"}`}
        data-testid={testid}
        disabled={disabled}
        onClick={() => void s.pay(v.key)}
      >
        {label}
        <span className="sr-only">{v.verified ? ` (${v.name})` : `: ${v.name} isn't verified`}</span>
      </button>
    </div>
  );
}

/** "What you bought" + the receipt, after a settled payment. */
export function PurchaseCard({ p, vendor }: { p: PaymentRun; vendor?: Vendor }) {
  const lines = deliveredLines(p.delivered);
  const topic = p.delivered && typeof p.delivered === "object" ? (p.delivered as Record<string, unknown>).topic : undefined;
  let raw = "";
  try {
    raw = JSON.stringify(p.delivered, null, 2) ?? "";
  } catch {
    raw = String(p.delivered);
  }
  return (
    <div className="tr-purchase">
      <div>
        <Kicker>What you bought</Kicker>
        <h3>
          {p.vendorName}
          {typeof topic === "string" ? `: ${topic.slice(0, 80)}` : ""}
        </h3>
        {lines.length > 0 ? (
          <ul>
            {lines.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        ) : (
          <p className="tr-dim">The vendor delivered an empty response.</p>
        )}
        {raw && (
          <details className="tr-raw">
            <summary>The vendor&apos;s raw reply (shown as text)</summary>
            <pre>{raw.slice(0, 4_000)}</pre>
          </details>
        )}
      </div>
      <div>
        <Kicker>Receipt</Kicker>
        <div className="tr-field">
          <span>Paid to</span>
          <span>
            {p.vendorName}
            {vendor?.verified ? " (verified)" : ""}
          </span>
        </div>
        <div className="tr-field">
          <span>Amount</span>
          <span>
            <Amount value={p.amount} unit />
          </span>
        </div>
        <div className="tr-field">
          <span>Gas</span>
          <span>Covered by the facilitator</span>
        </div>
        <div className="tr-field">
          <span>Stage</span>
          <span>{STAGE_LABEL[p.stage]}</span>
        </div>
        <div className="tr-field">
          <span>Transaction</span>
          <span>
            <TxLink tx={p.tx} explorerUrl={p.explorerUrl} copy none="none" />
          </span>
        </div>
        {p.explorerUrl && (
          <a href={p.explorerUrl} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>
            View on the explorer <span aria-hidden="true">↗</span>
            <span className="sr-only"> (opens the explorer)</span>
          </a>
        )}
      </div>
    </div>
  );
}
