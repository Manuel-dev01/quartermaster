"use client";
/** Judge sandbox (G4 critical path). data-* attributes are hooks for dev/g4-timing.mjs; keep them in a redesign. */
import { ErrorNote, Ladder, TxLink } from "@/components/bare";
import { SiteHeader } from "@/components/qm";
import { useSandbox } from "@/hooks";
import { countdown, formatDuration, formatTusd, shortAddress } from "@/lib/format";
import type { AttackKind } from "@/lib/sandbox";
import { useEffect, useState } from "react";

function useNow(ms = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export default function TryPage() {
  const s = useSandbox();
  const now = useNow();
  const busy = ["creating-key", "requesting-session", "loading-vendors", "paying"].includes(s.phase);
  const canPay = ["ready", "paid", "payment-failed"].includes(s.phase);
  const p = s.payment;
  return (
    <>
    <SiteHeader suffix="Sandbox" />
    <main className="qm-plain">
    <section data-testid="sandbox" data-phase={s.phase} data-mode={s.mode} aria-busy={busy}>
      <h1>Judge sandbox</h1>
      <p>
        Your browser makes a throwaway key and gets a budget of 0.05 tUSD8 for 30 minutes, carved out of a real treasury. You pay a real vendor
        over x402; the facilitator pays the gas, so you need no wallet and no tokens.
        {s.mode === "simulated" && <strong> Mock mode: payments are simulated.</strong>}
      </p>

      {(s.phase === "idle" || s.phase === "expired" || s.phase === "error") && (
        <button type="button" data-testid="start" onClick={() => void s.start()}>
          {s.phase === "idle" ? "Start: get a 0.05 tUSD8 budget" : "Start a new session"}
        </button>
      )}
      <p role="status">
        {s.phase === "creating-key" && "Making a session key in your browser…"}
        {s.phase === "requesting-session" && "Asking the treasury for a capped budget…"}
        {s.phase === "loading-vendors" && "Loading the vendor catalog…"}
        {s.phase === "paying" && "Paying…"}
      </p>
      <ErrorNote error={s.error} />

      {s.session && (
        <section aria-labelledby="session-h">
          <h2 id="session-h">Your session</h2>
          <dl>
            <dt>Session key</dt>
            <dd className="mono">{shortAddress(s.address)} (kept in this tab only)</dd>
            <dt>Budget left</dt>
            <dd data-testid="remaining">
              {formatTusd(s.remaining)} of {formatTusd(s.session.cap)}
            </dd>
            <dt>Time left</dt>
            <dd>{countdown(s.session.expiresAt, now)}</dd>
          </dl>
          <h3>Your limits</h3>
          <ul>
            {s.limits.map((l) => (
              <li key={l}>{l.replace(/0x[0-9a-fA-F]{40}/g, (a) => shortAddress(a))}</li>
            ))}
          </ul>
        </section>
      )}

      {s.vendors.length > 0 && (
        <section aria-labelledby="vendors-h">
          <h2 id="vendors-h">1. Pay a vendor</h2>
          <fieldset disabled={!canPay}>
            <legend>Vendors</legend>
            {s.vendors
              .filter((v) => v.verified)
              .map((v) => (
                <label key={v.key}>
                  <input type="radio" name="vendor" value={v.key} checked={s.selectedVendor === v.key} onChange={() => s.selectVendor(v.key)} /> {v.name}: {v.price} tUSD8 —{" "}
                  {v.description}
                </label>
              ))}
          </fieldset>
          <button type="button" data-testid="pay" disabled={!canPay} onClick={() => void s.pay()}>
            Pay {s.vendors.find((v) => v.key === s.selectedVendor)?.name ?? "vendor"}
          </button>
        </section>
      )}

      {p && (
        <section aria-labelledby="pay-h" data-testid="payment" data-status={p.status} data-stage={p.stage}>
          <h2 id="pay-h">
            {p.vendorName}: {formatTusd(p.amount)}
          </h2>
          <Ladder steps={p.ladder} startedAt={p.startedAt} />
          {p.tx && (
            <p>
              Transaction <TxLink href={p.explorerUrl} tx={p.tx} />
            </p>
          )}
          {p.finalityNote && <p>{p.finalityNote}</p>}
          {p.reason && <p data-tone="bad">{p.reason}</p>}
          {p.delivered != null && (
            <details>
              <summary>What the vendor delivered</summary>
              <pre>{JSON.stringify(p.delivered, null, 2)}</pre>
            </details>
          )}
        </section>
      )}

      {s.timing.firstSequencedAt && (
        <p data-testid="timing" data-click-ms={s.timing.clickToSettledMs ?? ""} data-page-ms={s.timing.pageToSettledMs ?? ""}>
          From your click to a settled payment: <strong>{formatDuration(s.timing.clickToSettledMs)}</strong>
          {s.timing.pageToSettledMs ? ` (${formatDuration(s.timing.pageToSettledMs)} since the page loaded)` : ""}.
        </p>
      )}

      {s.session && (
        <section aria-labelledby="break-h">
          <h2 id="break-h">2. Now try to break it</h2>
          <ul>
            {(Object.keys(s.attacks) as AttackKind[]).map((k) => {
              const a = s.attacks[k];
              return (
                <li key={k} data-testid={`attack-${k}`} data-status={a.status}>
                  <button type="button" disabled={!canPay || a.status === "running"} onClick={() => void s.attack(k)}>
                    {a.title}
                  </button>{" "}
                  <small>{a.attempt}</small>
                  {a.status === "running" && <p role="status">Trying…</p>}
                  {a.reason && (
                    <p data-tone={a.status === "refused" ? "good" : a.status === "accepted" ? "bad" : "warn"}>
                      {a.status === "refused" ? "Refused: " : a.status === "accepted" ? "Not refused (a bug): " : ""}
                      {a.reason}
                      {a.layer && <small> (stopped by the {a.layer}{a.ms !== null ? `, ${formatDuration(a.ms)}` : ""})</small>}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {s.phase !== "idle" && (
        <button type="button" onClick={s.reset}>
          Throw this key away and start over
        </button>
      )}
    </section>
    </main>
    </>
  );
}
