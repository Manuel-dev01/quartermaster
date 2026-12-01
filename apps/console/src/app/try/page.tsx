"use client";
/**
 * Judge sandbox (TryIt Lookout; the G4 critical path). Every step is bound to useSandbox (src/lib/sandbox.ts).
 * KEEP the data-testid / data-phase / data-status / data-stage / data-click-ms / data-page-ms attributes: dev/g4-timing.mjs
 * clicks [data-testid=start], waits for data-phase="ready", clicks [data-testid=pay], waits on [data-testid=payment]
 * data-status, then clicks the first button in each [data-testid=attack-*] and reads its first <p>.
 */
import Link from "next/link";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Amount, FinalityChip, FinalityLadder, InlineError, Kicker, RefusalCard, SiteHeader, TxLink, amount3, refusalCopy } from "@/components/qm";
import { useSandbox } from "@/hooks";
import { formatDuration } from "@/lib/format";
import type { AttackKind } from "@/lib/sandbox";
import { StateBoard } from "./board";
import { BudgetAside, PurchaseCard, VendorRow, canPayIn, isLoading, layerWord, mmss } from "./parts";
import "./try.css";

const STEPS = ["Get a budget", "Buy", "Break it", "Done"];
const ATTACK_ORDER: AttackKind[] = ["unverified-payee", "over-cap", "replay"];
const FINISHED = ["refused", "accepted", "error"];
/** How many of the five loading bars each loading phase fills. */
const LOAD_BARS: Record<string, number> = { "creating-key": 0, "requesting-session": 2, "loading-vendors": 3 };

function useNow(active: boolean, ms = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return now;
}

const ArrowIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
);

export default function TryPage() {
  const s = useSandbox();
  const [view, setView] = useState<"shop" | "done">("shop");
  const [wantBreak, setWantBreak] = useState(false);
  const [lastAttack, setLastAttack] = useState<AttackKind | null>(null);
  const [doneAt, setDoneAt] = useState<number | null>(null);
  const breakRef = useRef<HTMLHeadingElement>(null);
  const doneRef = useRef<HTMLHeadingElement>(null);

  const startedAt = s.timing.startedAt;
  const now = useNow(!!startedAt && !doneAt);
  const busy = isLoading(s.phase) || s.phase === "paying";
  const canPay = canPayIn(s.phase);
  const p = s.payment;
  const settledPays = s.payments.filter((x) => x.status === "settled");
  const attacks = ATTACK_ORDER.map((k) => s.attacks[k]);
  const tried = attacks.filter((a) => FINISHED.includes(a.status));
  const refused = attacks.filter((a) => a.status === "refused");
  const accepted = attacks.filter((a) => a.status === "accepted");
  const showBreak = !!s.session && (wantBreak || settledPays.length > 0 || attacks.some((a) => a.status !== "idle"));
  const inShop = !!s.session && (canPay || s.phase === "paying");
  const showDone = view === "done" && !!s.session;
  const stepIdx = showDone ? 3 : showBreak ? 2 : s.session ? 1 : 0;
  const selected = s.selectedVendor ?? s.vendors.find((v) => v.verified)?.key ?? null;
  const vendorOf = (key: string | undefined) => s.vendors.find((v) => v.key === key);

  // A new session (start / reset / restore after expiry) goes back to the shop.
  const sessionKey = s.session?.address ?? null;
  useEffect(() => {
    setView("shop");
    setWantBreak(false);
    setLastAttack(null);
    setDoneAt(null);
  }, [sessionKey]);

  useEffect(() => {
    if (view === "done") doneRef.current?.focus();
  }, [view]);

  const start = () => void s.start();
  const restart = () => {
    s.reset();
    setView("shop");
  };
  const goBreak = () => {
    setWantBreak(true);
    requestAnimationFrame(() => {
      breakRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      breakRef.current?.focus({ preventScroll: true });
    });
  };
  const runAttack = (k: AttackKind) => {
    setLastAttack(k);
    void s.attack(k);
  };
  const finish = () => {
    setDoneAt(Date.now());
    setView("done");
    window.scrollTo({ top: 0 });
  };

  const elapsed = startedAt ? (doneAt ?? now) - startedAt : 0;
  const last = lastAttack ? s.attacks[lastAttack] : null;

  return (
    <>
      <SiteHeader suffix="Sandbox">
        <span className="tr-timer" aria-label={`Time elapsed: ${mmss(elapsed)}`} suppressHydrationWarning>
          <span aria-hidden="true">⏱ {mmss(elapsed)}</span>
        </span>
      </SiteHeader>
      <main id="main">
        <ol className="tr-progress" aria-label="Progress">
          {STEPS.map((label, i) => (
            <li key={label} aria-current={i === stepIdx ? "step" : undefined} data-state={i < stepIdx ? "done" : i === stepIdx ? "now" : "todo"}>
              <span className="tr-progress-n">
                {i < stepIdx ? <span aria-label="done">✓</span> : i + 1}
              </span>
              <span className="tr-progress-label">{label}</span>
            </li>
          ))}
        </ol>

        <div className="tr-layout">
          <BudgetAside s={s} />

          <section className="tr-main" data-testid="sandbox" data-phase={s.phase} data-mode={s.mode} aria-busy={busy} aria-label="Sandbox">
            {s.mode === "simulated" && (
              <p className="tr-small tr-dim">
                <strong>Mock mode:</strong> payments are simulated; nothing touches a chain.
              </p>
            )}

            {showDone ? (
              <DoneView s={s} elapsed={elapsed} settled={settledPays.length} tried={tried.length} refused={refused} accepted={accepted.length} headingRef={doneRef} onRestart={restart} />
            ) : (
              <>
                {s.phase === "idle" && (
                  <div className="tr-step">
                    <span className="tr-kicker">Step 1 · Get a budget</span>
                    <h1 className="tr-h1">Become an agent with 0.05 tUSD8 for 30 minutes.</h1>
                    <p className="tr-lede">
                      Your browser makes a throwaway key and gets a budget carved out of a real treasury on QDay&apos;s Aevum testnet. You can spend it,
                      but only inside its rules. The chain checks those rules on every payment, not you.
                    </p>
                    <p className="tr-small tr-dim" style={{ fontSize: 14 }}>
                      Gas is covered. Nothing to install, no wallet needed.
                    </p>
                    <div>
                      <button type="button" className="btn btn-primary tr-cta" data-testid="start" onClick={start}>
                        Get my budget <ArrowIcon />
                      </button>
                    </div>
                  </div>
                )}

                {isLoading(s.phase) && (
                  <div className="tr-step" role="status">
                    <span className="tr-kicker">Step 1</span>
                    <h1 className="tr-h1" style={{ color: "var(--color-neutral-600)" }}>
                      Issuing your budget…
                    </h1>
                    <div className="tr-loading-bars" aria-hidden="true">
                      {[0, 1, 2, 3, 4].map((i) => (
                        <span key={i} data-on={i <= (LOAD_BARS[s.phase] ?? -1) || undefined} />
                      ))}
                    </div>
                    <ol className="tr-substeps">
                      {(
                        [
                          ["creating-key", "Making a session key in your browser"],
                          ["requesting-session", "Asking the treasury for a capped budget"],
                          ["loading-vendors", "Loading the verified vendor catalog"],
                        ] as const
                      ).map(([ph, text], i, all) => {
                        const at = all.findIndex(([x]) => x === s.phase);
                        const state = i < at ? "done" : i === at ? "now" : "todo";
                        return (
                          <li key={ph} data-state={state}>
                            <span aria-hidden="true">{state === "done" ? "✓ " : state === "now" ? "● " : "○ "}</span>
                            {text}
                            {state === "now" ? "…" : state === "done" ? " (done)" : ""}
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                )}

                {s.phase === "error" && (
                  <div className="tr-step" role="alert">
                    <span className="tr-kicker">Step 1</span>
                    <h1 className="tr-h2">We couldn&apos;t start your sandbox.</h1>
                    <p className="tr-lede">{s.error ?? "Something went wrong."}</p>
                    <p className="tr-small">Nothing was charged and no budget was created. Try again in a few seconds.</p>
                    <div className="tr-actions">
                      <button type="button" className="btn btn-primary tr-cta" data-testid="start" onClick={start}>
                        Try again
                      </button>
                      <button type="button" className="btn btn-ghost" onClick={restart}>
                        Start over
                      </button>
                    </div>
                  </div>
                )}

                {s.phase === "expired" && (
                  <div className="tr-step" role="status">
                    <span className="tr-kicker">Expired</span>
                    <h1 className="tr-h2">Your 30 minutes are up.</h1>
                    <p className="tr-lede">This budget expired and can&apos;t pay anyone. Your receipts stay on the left. Start a new one to keep going.</p>
                    <div className="tr-actions">
                      <button type="button" className="btn btn-primary tr-cta" data-testid="start" onClick={start}>
                        Get a new budget
                      </button>
                      {settledPays.length > 0 && (
                        <button type="button" className="btn btn-secondary tr-cta" onClick={finish}>
                          See your summary
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {inShop && (
                  <>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <span className="tr-kicker">Step 2 · Buy something</span>
                      <h1 className="tr-h2">Pick a verified vendor and buy.</h1>
                    </div>
                    <div className="tr-vendors">
                      {s.vendors.map((v) => (
                        <VendorRow key={v.key} v={v} s={s} testid={v.key === selected && v.verified ? "pay" : undefined} />
                      ))}
                    </div>
                    {s.error && <InlineError>{s.error}</InlineError>}

                    {p && (
                      <div data-testid="payment" data-status={p.status} data-stage={p.stage} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                        <div className="tr-panel" aria-live="polite">
                          <div className="tr-row-between">
                            <strong>
                              {p.status === "running" ? `Paying ${p.vendorName}` : p.status === "settled" ? `Paid ${p.vendorName}` : `Payment to ${p.vendorName} didn't go through`}
                              {" · "}
                              <Amount value={p.amount} />
                            </strong>
                            <span className="tr-small tr-dim">
                              {p.status === "running"
                                ? "Usually about 15 seconds."
                                : p.status === "settled"
                                  ? p.stage === "verified"
                                    ? "ZK-verified on L1. Final."
                                    : "Final proof follows in about 80 min. You can keep going."
                                  : "No money moved."}
                            </span>
                          </div>
                          <FinalityLadder stage={p.stage} steps={p.ladder} startedAt={p.startedAt} failedReason={p.reason} finalityNote={p.finalityNote} />
                          {p.status === "running" && (
                            <div className="tr-pending" role="status">
                              <span aria-hidden="true" />
                              Still settling. Don&apos;t pay again.
                            </div>
                          )}
                          {p.status === "failed" && (
                            <div className="tr-failed" role="alert">
                              <strong>Nothing was charged and your budget is unchanged.</strong>
                              <span>
                                {p.reason ?? "The payment was refused."}
                                {p.layer && <span className="tr-dim"> (stopped by the {layerWord(p.layer)})</span>}
                              </span>
                            </div>
                          )}
                        </div>
                        {p.status === "settled" && <PurchaseCard p={p} vendor={vendorOf(p.vendorKey)} />}
                      </div>
                    )}

                    {s.timing.firstSequencedAt && (
                      <p className="tr-timing" data-testid="timing" data-click-ms={s.timing.clickToSettledMs ?? ""} data-page-ms={s.timing.pageToSettledMs ?? ""}>
                        From your click to a settled payment: <strong>{formatDuration(s.timing.clickToSettledMs)}</strong>
                        {s.timing.pageToSettledMs ? ` (${formatDuration(s.timing.pageToSettledMs)} since the page loaded)` : ""}.
                      </p>
                    )}

                    <div className="tr-actions">
                      <button type="button" className="btn btn-primary tr-cta" onClick={goBreak} disabled={settledPays.length === 0 || s.phase === "paying"}>
                        Now try to break it <ArrowIcon />
                      </button>
                      <span className="tr-small tr-dim">{settledPays.length ? "Buy more if you like." : "Buy at least one thing first."}</span>
                    </div>
                  </>
                )}

                {showBreak && s.phase !== "expired" && (
                  <section aria-labelledby="tr-break-h" style={{ display: "flex", flexDirection: "column", gap: 24, borderTop: "2px solid var(--color-divider)", paddingTop: 24 }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <span className="tr-kicker">Step 3 · Break it</span>
                      <h2 className="tr-h2" id="tr-break-h" ref={breakRef} tabIndex={-1}>
                        Now try to break it.
                      </h2>
                      <p style={{ fontSize: 16, maxWidth: "36em" }}>
                        Each of these is a real payment attempt from your agent. Imagine it has been hijacked. Every one is checked against your
                        budget&apos;s rules by the facilitator&apos;s simulation of the chain, or by the vendor.
                      </p>
                    </div>
                    <div className="tr-attacks">
                      {ATTACK_ORDER.map((k) => {
                        const a = s.attacks[k];
                        const label =
                          a.status === "running" ? "Submitting…" : a.status === "refused" ? "✓ Blocked" : a.status === "accepted" ? "✕ Got through" : a.status === "error" ? "Try again" : a.status === "needs-payment" ? "Buy something first" : "Try it";
                        return (
                          <div key={k} className="tr-attack" data-testid={`attack-${k}`} data-status={a.status} data-last={lastAttack === k || undefined}>
                            <strong>{a.title}</strong>
                            <span className="tr-attack-try">{a.attempt}</span>
                            <button
                              type="button"
                              className={`btn ${a.status === "idle" || a.status === "error" ? "btn-primary" : "btn-secondary"}`}
                              disabled={!canPay || a.status === "running" || a.status === "refused"}
                              onClick={() => runAttack(k)}
                            >
                              {label}
                              <span className="sr-only">: {a.title}</span>
                            </button>
                            {a.status !== "idle" && a.status !== "running" && (
                              <p className="tr-attack-result">
                                {a.status === "refused"
                                  ? `${refusalCopy(a.code, a.reason).headline} Refused by the ${layerWord(a.layer)}${a.ms !== null ? ` in ${formatDuration(a.ms)}` : ""}.`
                                  : a.status === "accepted"
                                    ? "Not refused. That's a bug: this attack got through."
                                    : a.status === "needs-payment"
                                      ? (a.reason ?? "Make one payment first.")
                                      : `Couldn't try it: ${a.reason ?? "unknown error"}`}
                              </p>
                            )}
                            {a.status === "running" && (
                              <p className="tr-attack-result tr-dim" role="status">
                                Trying…
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <div aria-live="assertive">
                      {last?.status === "refused" && (
                        <RefusalCard
                          tried={last.attempt}
                          reason={last.reason}
                          code={last.code}
                          layer={last.layer}
                          budget={s.remaining !== null ? `Unchanged · ${amount3(s.remaining)} left` : "Unchanged"}
                        />
                      )}
                      {last?.status === "accepted" && (
                        <div className="tr-bug" role="alert">
                          <strong>That attack got through. It shouldn&apos;t have.</strong>
                          <span>{last.reason ?? "The payment was accepted."} This is a bug in the budget&apos;s rules; please report it.</span>
                        </div>
                      )}
                      {(last?.status === "error" || last?.status === "needs-payment") && <InlineError>{last.reason}</InlineError>}
                    </div>

                    <div className="tr-actions">
                      <button type="button" className="btn btn-primary tr-cta" onClick={finish} disabled={tried.length === 0}>
                        See your summary <ArrowIcon />
                      </button>
                      <span className="tr-small tr-dim">{tried.length} of 3 attacks tried</span>
                    </div>
                  </section>
                )}
              </>
            )}

            {s.phase !== "idle" && !showDone && (
              <div>
                <button type="button" className="btn btn-ghost" onClick={restart}>
                  Throw this key away and start over
                </button>
              </div>
            )}
          </section>
        </div>

        <StateBoard s={s} />
      </main>
    </>
  );
}

function DoneView({
  s,
  elapsed,
  settled,
  tried,
  refused,
  accepted,
  headingRef,
  onRestart,
}: {
  s: ReturnType<typeof useSandbox>;
  elapsed: number;
  settled: number;
  tried: number;
  refused: ReturnType<typeof useSandbox>["attacks"][AttackKind][];
  accepted: number;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onRestart: () => void;
}) {
  const paid = s.payments.filter((p) => p.status === "settled");
  const issuedMs = s.timing.sessionAt && s.timing.startedAt ? s.timing.sessionAt - s.timing.startedAt : null;
  const firstPay = paid[paid.length - 1];
  const payMs = firstPay?.sequencedAt ? firstPay.sequencedAt - firstPay.startedAt : null;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <span className="tr-kicker">Done</span>
        <h1 className="tr-h1" ref={headingRef} tabIndex={-1}>
          Done in {mmss(elapsed)}.
        </h1>
        <p className="tr-lede">
          You paid {plural(settled, "verified vendor")} and tried {plural(tried, "attack")}.{" "}
          {accepted > 0 ? `${accepted} got through, which is a bug.` : tried > 0 ? `${tried === 1 ? "It was" : `All ${tried} were`} blocked.` : ""}
        </p>
      </div>
      <div className="tr-done-grid">
        <div>
          <Kicker>Paid</Kicker>
          {paid.length === 0 && <p className="tr-dim tr-small">Nothing paid.</p>}
          {paid.map((p) => (
            <div key={p.id} className="tr-done-row">
              <strong>{p.vendorName}</strong>
              <Amount value={p.amount} />
              <FinalityChip stage={p.stage} />
              <TxLink tx={p.tx} explorerUrl={p.explorerUrl} />
            </div>
          ))}
        </div>
        <div>
          <Kicker>Blocked</Kicker>
          {refused.length === 0 && <p className="tr-dim tr-small">No attempts refused yet.</p>}
          {refused.map((a) => (
            <div key={a.kind} className="tr-done-row">
              <strong>{a.title}</strong>
              <span>{refusalCopy(a.code, a.reason).headline}</span>
              <span className="tr-dim tr-small">{a.layer === "vendor" ? "Refused by the vendor" : "No transaction, no gas spent"}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="tr-saw">
        <h2>What you just saw</h2>
        <ol>
          <li>A budget with rules was issued to you{issuedMs !== null ? ` in ${formatDuration(issuedMs)}` : ""}. It&apos;s a signed delegation, so it cost no gas.</li>
          <li>
            Payments to verified vendors went through and reached Sequenced{payMs !== null ? ` in ${formatDuration(payMs)}` : ""}. The ZK proof follows in about 80
            minutes.
          </li>
          <li>Every attempt to break a rule was refused by the budget&apos;s on-chain rules or by the vendor, not by the agent&apos;s judgement.</li>
          <li>A refused payment never touched your budget: {s.remaining !== null ? `${amount3(s.remaining)} tUSD8 is still left` : "it's unchanged"}.</li>
        </ol>
      </div>
      <div className="tr-actions">
        <Link className="btn btn-primary tr-cta" href="/story">
          Watch the full story
        </Link>
        <Link className="btn btn-secondary tr-cta" href="/console/setup">
          Set up your own treasury
        </Link>
        <button type="button" className="btn btn-ghost" style={{ minHeight: 48, padding: "0 12px" }} onClick={onRestart}>
          Start over
        </button>
      </div>
    </>
  );
}
