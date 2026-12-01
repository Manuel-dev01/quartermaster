/**
 * Folds the red-team SSE stream (RunEvent[]) into one result per case. Handles both the real gateway, which parses
 * services/redteam's log lines (`── 01-injection: <title>` → status "running"; `✓ [chain] <check>: <reason>` with a
 * tx; `=> blocked: <summary>` as step "case result"; the closing `BLOCKED 01-injection <summary>` lines), and the
 * console's mock (step = the case title, note = the case id or the reason).
 */
import type { RunEvent } from "@quartermaster/api";
import { CASES, type CaseResult, type CaseStatus } from "./recorded";

const ID = /^\d{2}-[a-z0-9-]+$/;

/** Which case an event names, if any (by id in step or note, or by the suite's title). */
export function caseOf(ev: Pick<RunEvent, "step" | "note">): string | null {
  for (const s of [ev.step, ev.note]) if (s && ID.test(s.trim()) && CASES.some((c) => c.id === s.trim())) return s.trim();
  const t = ev.step.trim().toLowerCase();
  return CASES.find((c) => c.title.toLowerCase() === t)?.id ?? null;
}

/** Map a streamed status word to a case status ("BLOCKED" → blocked, "FAILED" → failed, …). */
export function statusOf(s: string): CaseStatus | null {
  const v = s.trim().toLowerCase();
  if (v === "running") return "running";
  if (v === "blocked") return "blocked";
  if (v === "failed" || v === "not blocked") return "failed";
  if (v === "error") return "error";
  if (v === "skipped") return "skipped";
  return null;
}

const FINAL: CaseStatus[] = ["blocked", "failed", "error", "skipped"];

/**
 * Results per case id. Cases the stream hasn't reached are "queued" while `running`, and "idle" (not run) after.
 * A case's tx is the first on-chain refusal seen for it (checks at the chain layer win over others).
 */
export function foldRun(events: RunEvent[], running: boolean): Record<string, CaseResult> {
  const out: Record<string, CaseResult> = {};
  const chainTx: Record<string, boolean> = {};
  let current: string | null = null;
  for (const ev of events) {
    if (ev.done) continue;
    const id = caseOf(ev);
    const st = statusOf(ev.status);
    if (id && st === "running") {
      current = id;
      out[id] = { status: "running", reason: null, tx: null, explorerUrl: null };
      continue;
    }
    if (ev.step === "case result" && current && st && FINAL.includes(st)) {
      const prev = out[current];
      out[current] = { status: st, reason: ev.note ?? prev?.reason ?? null, tx: prev?.tx ?? ev.tx, explorerUrl: prev?.explorerUrl ?? ev.explorerUrl };
      continue;
    }
    if (id && st && FINAL.includes(st)) {
      const prev = out[id];
      // The closing summary lines repeat a case's result; keep the tx already found for it.
      out[id] = { status: st, reason: ev.note ?? prev?.reason ?? null, tx: prev?.tx ?? ev.tx, explorerUrl: prev?.explorerUrl ?? ev.explorerUrl };
      continue;
    }
    // A check line inside the current case: remember its tx (prefer the chain layer's).
    if (current && ev.tx && out[current]) {
      const isChain = ev.actor === "chain";
      const c = out[current]!;
      if (!c.tx || (isChain && !chainTx[current])) {
        out[current] = { ...c, tx: ev.tx, explorerUrl: ev.explorerUrl };
        if (isChain) chainTx[current] = true;
      }
    }
  }
  for (const c of CASES) if (!out[c.id]) out[c.id] = { status: running ? "queued" : "idle", reason: null, tx: null, explorerUrl: null };
  return out;
}

export interface RunTally {
  /** Cases that finished (blocked, failed, error or skipped). */
  finished: number;
  blocked: number;
  /** Cases that actually ran to a verdict (not skipped). */
  ran: number;
  skipped: number;
  /** Failed or errored: an attack got through, or couldn't be tried. */
  bad: number;
}

export function tally(results: Record<string, CaseResult>): RunTally {
  const v = Object.values(results);
  const n = (s: CaseStatus) => v.filter((r) => r.status === s).length;
  const blocked = n("blocked");
  const skipped = n("skipped");
  const bad = n("failed") + n("error");
  return { finished: blocked + skipped + bad, blocked, ran: blocked + bad, skipped, bad };
}

/** One stream line in plain text: "red-team · Prompt injection: blocked (reason)". */
export function eventLine(ev: RunEvent): string {
  const id = caseOf(ev);
  const name = id ? (CASES.find((c) => c.id === id)?.name ?? ev.step) : ev.step;
  return `${ev.actor} · ${name}: ${ev.status}${ev.note && ev.note !== id ? ` (${ev.note})` : ""}`;
}

/** Colour class for a stream line; the line's text always says the same thing in words. */
export function eventKind(ev: RunEvent): "blocked" | "bad" | "info" | "plain" {
  if (ev.done) return ev.pass === false ? "bad" : "blocked";
  const s = statusOf(ev.status);
  if (s === "blocked") return "blocked";
  if (s === "failed" || s === "error") return "bad";
  if (/^(info|ok|started)$/i.test(ev.status)) return "info";
  return "plain";
}
