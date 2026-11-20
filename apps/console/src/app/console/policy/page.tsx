"use client";
/** Policy assistant: plain text → a caveat preview. The model proposes; a human signs (nothing is signed here). */
import { useState } from "react";
import Link from "next/link";
import { ErrorNote } from "@/components/bare";
import { usePolicyPreview } from "@/hooks";
import { formatTusd, periodText } from "@/lib/format";

export default function PolicyPage() {
  const p = usePolicyPreview();
  const [text, setText] = useState("Give Growth $50 a week for data vendors, reputation at least 80, no single payment over $2, until month end.");
  const r = p.result;
  return (
    <>
      <h1>Policy assistant</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void p.preview(text);
        }}
      >
        <label htmlFor="policy-text">Describe the budget</label>
        <br />
        <textarea id="policy-text" rows={3} cols={60} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} />
        <br />
        <button type="submit" disabled={p.status === "loading"}>
          {p.status === "loading" ? "Reading…" : "Preview the rules"}
        </button>
      </form>
      <ErrorNote error={p.error} />
      {r && (
        <section aria-labelledby="pv-h">
          <h2 id="pv-h">What you would sign</h2>
          <ul>
            {r.plain.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          {r.warnings.length > 0 && (
            <>
              <h3>Check before signing</h3>
              <ul>
                {r.warnings.map((w) => (
                  <li key={w} data-tone="warn">
                    {w}
                  </li>
                ))}
              </ul>
            </>
          )}
          <dl>
            <dt>Delegate</dt>
            <dd>{r.policy.delegateLabel}</dd>
            <dt>Cap</dt>
            <dd>{formatTusd(r.policy.cap)}</dd>
            <dt>Rate</dt>
            <dd>{periodText(r.policy.period) || "none"}</dd>
            <dt>Per payment</dt>
            <dd>{formatTusd(r.policy.maxPerPayment, { nullText: "no limit" })}</dd>
            <dt>Payees</dt>
            <dd>
              {r.policy.payees}, reputation ≥ {r.policy.minReputation}
            </dd>
          </dl>
          <p>
            Nothing has been signed. To grant it from your own treasury, continue in <Link href="/console/setup">Your treasury</Link>.
          </p>
        </section>
      )}
    </>
  );
}
