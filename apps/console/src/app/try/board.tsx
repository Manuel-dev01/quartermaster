"use client";
/**
 * "Every state the sandbox can be in": one card per phase of the real state machine (src/lib/sandbox.ts) plus the
 * break-it outcomes, with the card for the phase you're in marked "You are here".
 */
import { FinalityChip, StatusChip } from "@/components/qm";
import type { UseSandbox } from "@/hooks";
import type { AttackRun, SandboxPhase } from "@/lib/sandbox";
import type { ReactNode } from "react";

interface Card {
  label: string;
  phases: SandboxPhase[];
  body: ReactNode;
}

const ATTACK_STATUS: { status: AttackRun["status"]; text: string }[] = [
  { status: "idle", text: "Not tried yet." },
  { status: "running", text: "The attempt is on its way to the facilitator or the vendor." },
  { status: "refused", text: "Refused, as it should be. Your budget is unchanged." },
  { status: "accepted", text: "It got through. That would be a bug, and the page says so plainly." },
  { status: "error", text: "It couldn't be tried (for example, the network). Try again." },
  { status: "needs-payment", text: "A replay needs one real payment to copy first." },
];

const CARDS: Card[] = [
  {
    label: "Not started",
    phases: ["idle"],
    body: (
      <>
        <strong>No budget yet.</strong>
        <span>One click makes a key in your browser and asks the treasury for 0.05 tUSD8 for 30 minutes.</span>
        <div>
          <button type="button" className="btn btn-primary" disabled>
            Get my budget
          </button>
        </div>
      </>
    ),
  },
  {
    label: "Loading",
    phases: ["creating-key", "requesting-session", "loading-vendors"],
    body: (
      <>
        <div className="tr-skel" style={{ height: 36, width: "55%" }} aria-hidden="true" />
        <div className="tr-skel" style={{ height: 8 }} aria-hidden="true" />
        <span className="tr-dim">Creating your budget: a key in your browser, then a capped slice from the treasury, then the vendor catalog.</span>
      </>
    ),
  },
  {
    label: "Ready · no receipts",
    phases: ["ready"],
    body: (
      <>
        <strong>No receipts yet</strong>
        <span className="tr-dim">Buy something in step 2 and it shows up here.</span>
      </>
    ),
  },
  {
    label: "Pending payment",
    phases: ["paying"],
    body: (
      <>
        <div className="tr-cells" aria-hidden="true">
          <span data-c="on" />
          <span data-c="now" />
          <span />
          <span />
          <span />
        </div>
        <span>
          <strong>Submitted.</strong> Sequencing takes about 15 seconds.
        </span>
        <div className="tr-pending">
          <span aria-hidden="true" />
          Still settling. Don&apos;t pay again.
        </div>
        <div>
          <button type="button" className="btn btn-secondary" disabled>
            Wait…
          </button>
        </div>
      </>
    ),
  },
  {
    label: "Paid",
    phases: ["paid"],
    body: (
      <>
        <FinalityChip stage="sequenced" note />
        <span>The vendor delivered. The batch reaches L1 in about 30 minutes and its ZK proof in about 80. You can keep going.</span>
      </>
    ),
  },
  {
    label: "Payment failed",
    phases: ["payment-failed"],
    body: (
      <>
        <FinalityChip stage="failed" />
        <span>
          <strong>Nothing was charged</strong> and your budget is unchanged. The reason is shown in plain words, with the layer that stopped it.
        </span>
        <span className="tr-dim" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <StatusChip status="frozen" /> If a guardian froze the budget, every payment fails here until it&apos;s unfrozen.
        </span>
      </>
    ),
  },
  {
    label: "Error",
    phases: ["error"],
    body: (
      <>
        <strong>We couldn&apos;t reach the network.</strong>
        <span>Nothing was charged and your budget is unchanged. Try again in a few seconds.</span>
        <div>
          <button type="button" className="btn btn-secondary" disabled>
            Try again
          </button>
        </div>
      </>
    ),
  },
  {
    label: "Expired",
    phases: ["expired"],
    body: (
      <>
        <StatusChip status="expired" />
        <strong>Your 30 minutes are up.</strong>
        <span>This budget expired and can&apos;t pay anyone. Start a new one to keep going.</span>
        <div>
          <button type="button" className="btn btn-primary" disabled>
            Get a new budget
          </button>
        </div>
      </>
    ),
  },
];

export function StateBoard({ s }: { s: UseSandbox }) {
  const live = new Set(Object.values(s.attacks).map((a) => a.status));
  return (
    <section className="tr-board" aria-labelledby="tr-board-h">
      <div className="tr-board-title tr-label">
        <svg width="24" height="16" viewBox="0 0 24 16" aria-hidden="true">
          <rect width="24" height="16" fill="var(--color-text)" />
          <rect width="12" height="8" fill="var(--color-accent)" />
          <rect x="12" y="8" width="12" height="8" fill="var(--color-accent)" />
        </svg>
        State board
      </div>
      <h2 id="tr-board-h">Every state the sandbox can be in.</h2>
      <p className="tr-board-lede">
        These are the phases of the sandbox&apos;s state machine, in the order you meet them. The one you&apos;re in now is marked. The
        status line under each payment always moves signed → submitted → sequenced → verified.
      </p>
      <ol className="tr-board-grid">
        {CARDS.map((c) => {
          const here = c.phases.includes(s.phase);
          return (
            <li key={c.label} className="tr-card" aria-current={here ? "true" : undefined}>
              <div className="tr-card-head">
                <span className="tr-label">{c.label}</span>
                {here ? <span className="tr-here">● You are here</span> : <code>{c.phases.join(" · ")}</code>}
              </div>
              <div className="tr-card-body">{c.body}</div>
            </li>
          );
        })}
        <li className="tr-card" aria-current={s.session && [...live].some((x) => x !== "idle") ? "true" : undefined}>
          <div className="tr-card-head">
            <span className="tr-label">Break-it attempts</span>
            <code>attacks[kind].status</code>
          </div>
          <div className="tr-card-body">
            <ul className="tr-statuses">
              {ATTACK_STATUS.map((a) => (
                <li key={a.status} data-live={(s.session && live.has(a.status) && a.status !== "idle") || undefined}>
                  <code>{a.status}</code>
                  <span>
                    {a.text}
                    {s.session && live.has(a.status) && a.status !== "idle" && <strong> (one of yours is here)</strong>}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </li>
      </ol>
    </section>
  );
}
