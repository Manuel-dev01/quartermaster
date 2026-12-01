"use client";
/**
 * Red-team lab (designs/Lab Lookout.dc.html, #redteam): run services/redteam's nine cases through the gateway and
 * watch the SSE stream; every case should end blocked, with its reason and an on-chain record. Without a live run
 * (e.g. no admin token on the hosted demo) it shows the last recorded run from docs/evidence/redteam-44005.md.
 */
import { useMemo, useState } from "react";
import Link from "next/link";
import type { RunEvent } from "@quartermaster/api";
import { EmptyState, ErrorState, LoadingState, PageHeader, ProgressBar, Time, TxLink, dayClock, amount3 } from "@/components/qm";
import { useAdminToken, useOrg, useRun } from "@/hooks";
import { downloadText } from "@/lib/api";
import { MOCK } from "@/lib/config";
import { formatDuration } from "@/lib/format";
import { CASES, RECORDED, type CaseResult, type CaseStatus } from "./recorded";
import { eventKind, eventLine, foldRun, tally } from "./cases";

const TAG: Record<CaseStatus, string> = {
  idle: "NOT RUN",
  queued: "QUEUED",
  running: "RUNNING…",
  blocked: "BLOCKED ✓",
  failed: "GOT THROUGH ✗",
  error: "ERROR",
  skipped: "SKIPPED",
};

function CaseRow({ n, name, note, result, forkOnly }: { n: number; name: string; note: string; result: CaseResult; forkOnly?: boolean }) {
  const s = result.status;
  return (
    <li className="qm-rt-case" data-status={s}>
      <span className="qm-rt-n" aria-hidden="true">
        {String(n).padStart(2, "0")}
      </span>
      <div className="qm-rt-what">
        <strong>
          <span className="sr-only">Case {n}: </span>
          {name}
        </strong>
        <span className="qm-rt-note">
          {note}
          {forkOnly && !result.reason ? " Fork-only: it needs a local chain with test cheats." : ""}
        </span>
        {result.reason && (s === "blocked" || s === "failed" || s === "error" || s === "skipped") && (
          <span className="qm-rt-reason">
            {s === "blocked" ? "Reason: " : s === "skipped" ? "" : "What happened: "}
            {result.reason}
            {result.tx && (
              <>
                {" · "}
                <TxLink tx={result.tx} explorerUrl={result.explorerUrl} />
              </>
            )}
          </span>
        )}
      </div>
      <span className="qm-rt-tag" data-s={s}>
        {TAG[s]}
      </span>
    </li>
  );
}

function Stream({ events, state, starting }: { events: RunEvent[]; state: string; starting: boolean }) {
  const shown = events.slice(-200).reverse();
  return (
    <section aria-labelledby="rt-stream-h" className="qm-lab-panel qm-rt-stream">
      <div className="qm-rt-stream-head">
        <h2 id="rt-stream-h" className="qm-rt-stream-title">
          Event stream
        </h2>
        <span className="qm-rt-stream-state">{state}</span>
      </div>
      {starting && events.length === 0 ? (
        <div style={{ padding: 14 }}>
          <LoadingState label="Starting the suite on the gateway…" rows={2} />
        </div>
      ) : shown.length === 0 ? (
        <p className="qm-rt-log-empty">Run the suite to watch each attempt reach the chain. Newest lines appear at the top.</p>
      ) : (
        <ol className="qm-rt-log" role="log" aria-live="polite" aria-label="Red-team events, newest first" tabIndex={0}>
          {shown.map((e) => (
            <li key={`${e.runId}-${e.seq}`} data-k={eventKind(e)}>
              <Time at={e.at} seconds /> {eventLine(e)}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export default function RedTeamPage() {
  const run = useRun("redteam");
  const { token, setToken } = useAdminToken();
  const { org, error: orgError } = useOrg();
  const [draftToken, setDraftToken] = useState("");

  const live = run.status !== "idle" || run.events.length > 0;
  const active = run.status === "starting" || run.status === "running";
  const results = useMemo(() => (live ? foldRun(run.events, active) : RECORDED.results), [live, run.events, active]);
  const t = tally(results);
  const canRun = MOCK || !!token;
  const finished = live ? run.status === "done" : true;
  const recordedSpent = BigInt(RECORDED.balanceBefore) - BigInt(RECORDED.balanceAfter);
  const noBudgets = !!org && org.agents.length === 0;

  const streamState = active ? "● LIVE" : run.status === "done" ? "FINISHED" : run.status === "error" ? "STOPPED" : "IDLE";
  const runLabel = run.status === "starting" ? "Starting…" : run.status === "running" ? "Running…" : live ? "▶ Run again" : "▶ Run all 9 attacks";

  const exportReport = () => {
    const report = {
      kind: "quartermaster-redteam-report",
      source: live ? `live run ${run.runId ?? ""}`.trim() : RECORDED.source,
      chainId: live ? (org?.chainId ?? null) : RECORDED.chainId,
      ranAt: live ? (run.startedAt ? new Date(run.startedAt).toISOString() : null) : RECORDED.ranAt,
      summary: { blocked: t.blocked, ran: t.ran, skipped: t.skipped, gotThrough: t.bad },
      cases: CASES.map((c) => ({ id: c.id, name: c.name, ...results[c.id] })),
      events: live ? run.events : [],
    };
    downloadText(`redteam-${live ? (run.runId ?? "live") : "44005-recorded"}.json`, JSON.stringify(report, null, 2), "application/json");
  };

  return (
    <>
      <PageHeader kicker="TOOLS" title="Red-team lab" />

      {noBudgets && (
        <EmptyState
          title="No budgets to attack yet."
          body="The lab runs against your real budgets. Grant one first, then come back and try to break it. The results below are from the last recorded run."
          action={
            <Link className="btn btn-primary" href="/console/policy">
              Grant a first budget
            </Link>
          }
        />
      )}

      <div className="qm-lab-bar">
        <p className="qm-lede">Nine attacks against Acme&apos;s real budgets on testnet. Each one should end as blocked, with the rule that stopped it and an on-chain record.</p>
        <div className="qm-rt-run">
          <span className="qm-rt-count" aria-label={`${t.finished} of 9 cases finished`}>
            {t.finished} / 9
          </span>
          {active && (
            <button type="button" className="btn btn-secondary" onClick={run.stop}>
              Stop watching
            </button>
          )}
          <button type="button" className="btn btn-primary" disabled={active || !canRun || noBudgets} onClick={() => void run.start()} aria-describedby={!canRun ? "rt-token-why" : undefined}>
            {runLabel}
          </button>
        </div>
      </div>

      {!MOCK && (
        <details className="qm-lab-details">
          <summary>{token ? "Admin token set for this tab" : "Admin token: needed to run the suite on the hosted demo"}</summary>
          <form
            className="qm-lab-tokenrow"
            onSubmit={(e) => {
              e.preventDefault();
              setToken(draftToken.trim() || null);
              setDraftToken("");
            }}
          >
            <label className="field">
              <span className="field-label">Admin token</span>
              <input className="input" type="password" autoComplete="off" value={draftToken} onChange={(e) => setDraftToken(e.target.value)} placeholder={token ? "•••••• (saved for this tab)" : ""} />
              <span className="field-hint">Kept in this tab only (sessionStorage) and sent as a bearer token to the gateway.</span>
            </label>
            <button type="submit" className="btn btn-secondary">
              Save
            </button>
            {token && (
              <button type="button" className="btn btn-ghost" onClick={() => setToken(null)}>
                Forget it
              </button>
            )}
          </form>
        </details>
      )}
      {!canRun && (
        <p id="rt-token-why" className="qm-muted-sm" style={{ margin: 0 }}>
          Running the suite spends real testnet gas, so it needs the demo&apos;s admin token. Until then you&apos;re seeing the last recorded run.
        </p>
      )}

      <ProgressBar value={t.finished} max={9} label="Red-team progress" valueText={`${t.finished} of 9 cases finished`} />

      <div className="qm-rt-source">
        {live ? (
          <>
            <span className="qm-kicker" data-tone="amber">
              {active ? "Live run" : "This run"}
            </span>
            {run.startedAt && (
              <span>
                started <Time at={run.startedAt} seconds />
              </span>
            )}
            {run.finishedAt && run.startedAt && <span>took {formatDuration(run.finishedAt - run.startedAt)}</span>}
            {org && <span>chain {org.chainId}</span>}
          </>
        ) : (
          <>
            <span className="qm-kicker" data-tone="amber">
              Last recorded run
            </span>
            <span suppressHydrationWarning>{dayClock(RECORDED.ranAt)}</span>
            <span>Aevum testnet (chain {RECORDED.chainId})</span>
            <span className="qm-muted-sm">from {RECORDED.source}</span>
          </>
        )}
      </div>

      {run.status === "error" && (
        <ErrorState
          title="We couldn't reach the test network."
          body={run.error ?? "The run stopped before it finished."}
          onRetry={canRun ? () => void run.start() : undefined}
        />
      )}
      {orgError && !org && !live && <p className="qm-muted-sm">Couldn&apos;t read the org from the gateway ({orgError}). The recorded run below doesn&apos;t need it.</p>}

      {finished && t.finished > 0 && run.status !== "error" && (
        <div className="qm-rt-verdict" role="status" data-bad={t.bad > 0 || run.pass === false || undefined}>
          <div className="qm-rt-verdict-text">
            {t.bad > 0 || run.pass === false ? (
              <>
                <span className="qm-rt-verdict-big">
                  ✗ {t.bad} of {t.ran} got through.
                </span>
                <span>That&apos;s a bug, not a pass. The event stream shows which attempt wasn&apos;t refused.</span>
              </>
            ) : (
              <>
                <span className="qm-rt-verdict-big">
                  {t.blocked} of {t.ran} blocked.
                </span>
                <span>
                  {live
                    ? "Every refusal is backed by a reverted transaction or a settlement record."
                    : `No attack moved money. The ${amount3(recordedSpent)} tUSD8 the treasury spent went to the allowed payments the runaway and replay cases start from.`}
                  {t.skipped > 0 && ` ${t.skipped} fork-only case${t.skipped === 1 ? "" : "s"} can't run on Aevum.`}
                </span>
              </>
            )}
          </div>
          <button type="button" className="btn btn-secondary" onClick={exportReport}>
            Download report (JSON)
          </button>
        </div>
      )}

      <div className="qm-lab-split">
        <section aria-labelledby="rt-cases-h" className="qm-lab-main">
          <h2 id="rt-cases-h" className="sr-only">
            The nine cases
          </h2>
          <ol className="qm-rt-list">
            {CASES.map((c, i) => (
              <CaseRow key={c.id} n={i + 1} name={c.name} note={c.note} forkOnly={c.forkOnly} result={results[c.id] ?? { status: "idle", reason: null, tx: null, explorerUrl: null }} />
            ))}
          </ol>
        </section>
        <Stream events={run.events} state={streamState} starting={run.status === "starting"} />
      </div>
    </>
  );
}
