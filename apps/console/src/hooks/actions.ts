"use client";
/** Action hooks: approvals, kill switches, background runs (SSE), the policy assistant, the admin token. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Approval, ApproveResult, KillRequest, PolicyPreview, RunEvent, TxResult } from "@quartermaster/api";
import { gateway, getAdminToken, setAdminToken } from "@/lib/api";
import { INBOX_POLL_MS } from "@/lib/config";
import { plainError, shortAddress, shortHash } from "@/lib/format";
import { usePoll, type Polled } from "./usePoll";

export type BusyAction = "approving" | "rejecting";

/** Approvals inbox. approve/reject update the list optimistically from the gateway's answer. */
export function useApprovals(): Polled<Approval[]> & {
  approvals: Approval[];
  pending: Approval[];
  busy: Record<string, BusyAction>;
  /** Plain-language result per approval id (what happened, or why it failed). */
  results: Record<string, { ok: boolean; text: string; delegationHash?: string | null; tx?: string | null }>;
  approve: (id: string, o?: { signature?: `0x${string}` }) => Promise<ApproveResult | null>;
  /** `reason` is optional and saved with the rejection. */
  reject: (id: string, reason?: string) => Promise<Approval | null>;
} {
  const p = usePoll(() => gateway().approvals(), INBOX_POLL_MS);
  const [local, setLocal] = useState<Record<string, Approval>>({});
  const [busy, setBusy] = useState<Record<string, BusyAction>>({});
  const [results, setResults] = useState<Record<string, { ok: boolean; text: string; delegationHash?: string | null; tx?: string | null }>>({});
  const approvals = (p.data ?? []).map((a) => (local[a.id] && local[a.id]!.status !== "pending" && a.status === "pending" ? local[a.id]! : a));
  const mark = (id: string, b: BusyAction | null) =>
    setBusy((s) => {
      const n = { ...s };
      if (b) n[id] = b;
      else delete n[id];
      return n;
    });
  const approve = useCallback(
    async (id: string, o: { signature?: `0x${string}` } = {}) => {
      mark(id, "approving");
      try {
        const r = await gateway().approve(id, o);
        setLocal((s) => ({ ...s, [id]: r.approval }));
        setResults((s) => ({
          ...s,
          [id]: { ok: true, text: r.delegationHash ? `Approved. A single-use delegation was signed (${shortHash(r.delegationHash)}): exact payee and amount, 10 minutes.` : "Approved.", delegationHash: r.delegationHash, tx: r.tx },
        }));
        void p.refresh();
        return r;
      } catch (e) {
        setResults((s) => ({ ...s, [id]: { ok: false, text: `Couldn't approve: ${plainError(e)}` } }));
        return null;
      } finally {
        mark(id, null);
      }
    },
    [p],
  );
  const reject = useCallback(
    async (id: string, reason?: string) => {
      mark(id, "rejecting");
      try {
        const a = await gateway().reject(id, reason);
        setLocal((s) => ({ ...s, [id]: a }));
        setResults((s) => ({ ...s, [id]: { ok: true, text: "Rejected. The agent can't make this payment." } }));
        void p.refresh();
        return a;
      } catch (e) {
        setResults((s) => ({ ...s, [id]: { ok: false, text: `Couldn't reject: ${plainError(e)}` } }));
        return null;
      } finally {
        mark(id, null);
      }
    },
    [p],
  );
  return { ...p, approvals, pending: approvals.filter((a) => a.status === "pending"), busy, results, approve, reject };
}

/** Plain sentence for what a kill request will do, for the confirmation dialog. */
export function describeKill(k: KillRequest, labels: { node?: string; agent?: string } = {}): string {
  if (k.action === "tripDelegation") return `Freeze ${labels.node ?? `branch ${shortHash(k.delegationHash)}`} and every delegation under it. One guardian transaction; every payment through it is refused until it is reset.`;
  if (k.action === "quarantineAgent") return `Quarantine ${labels.agent ?? shortAddress(k.agent)}. Every chain this agent is in is refused, in this treasury.`;
  return "Freeze the whole treasury. Every agent, every branch, every payment stops at once.";
}

export type KillStatus = "idle" | "confirming" | "sending" | "done" | "error";

/**
 * Kill switches with a confirmation step:
 *   request(...) → confirming (show `description`) → confirm() → sending → done (result) | error;  cancel() → idle.
 */
export function useKill(): {
  status: KillStatus;
  pending: KillRequest | null;
  description: string | null;
  result: TxResult | null;
  error: string | null;
  freezeBranch: (delegationHash: `0x${string}`, reason: string, label?: string) => void;
  quarantineAgent: (agent: `0x${string}`, reason: string, label?: string) => void;
  freezeTreasury: (reason: string) => void;
  request: (k: KillRequest, labels?: { node?: string; agent?: string }) => void;
  confirm: () => Promise<TxResult | null>;
  /** Send without the hook's confirming step, for UIs that confirm themselves (qm KillSwitchButton). */
  send: (k: KillRequest, labels?: { node?: string; agent?: string }) => Promise<TxResult | null>;
  cancel: () => void;
} {
  const [status, setStatus] = useState<KillStatus>("idle");
  const [pending, setPending] = useState<KillRequest | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const [result, setResult] = useState<TxResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useCallback((k: KillRequest, labels?: { node?: string; agent?: string }) => {
    setPending({ ...k, reason: k.reason.slice(0, 200) } as KillRequest);
    setDescription(describeKill(k, labels));
    setResult(null);
    setError(null);
    setStatus("confirming");
  }, []);
  const post = useCallback(async (k: KillRequest) => {
    setStatus("sending");
    try {
      const r = await gateway().kill(k);
      setResult(r);
      setStatus(r.status === "failed" ? "error" : "done");
      if (r.status === "failed") setError("The guardian transaction failed on chain. Nothing was frozen.");
      return r;
    } catch (e) {
      setError(plainError(e));
      setStatus("error");
      return null;
    }
  }, []);
  const confirm = useCallback(async () => (pending ? post(pending) : null), [pending, post]);
  const send = useCallback(
    async (k: KillRequest, labels?: { node?: string; agent?: string }) => {
      const req = { ...k, reason: k.reason.slice(0, 200) } as KillRequest;
      setPending(req);
      setDescription(describeKill(k, labels));
      setResult(null);
      setError(null);
      return post(req);
    },
    [post],
  );
  const cancel = useCallback(() => {
    setPending(null);
    setDescription(null);
    setStatus("idle");
  }, []);
  return {
    status,
    pending,
    description,
    result,
    error,
    request,
    confirm,
    send,
    cancel,
    freezeBranch: (delegationHash, reason, label) => request({ action: "tripDelegation", delegationHash, reason }, { node: label }),
    quarantineAgent: (agent, reason, label) => request({ action: "quarantineAgent", agent, reason }, { agent: label }),
    freezeTreasury: (reason) => request({ action: "tripRealm", reason }),
  };
}

export type RunStatus = "idle" | "starting" | "running" | "done" | "error";

/** Start the showcase or the red-team suite and stream its events (SSE): idle → starting → running → done | error. */
export function useRun(kind: "showcase" | "redteam"): {
  status: RunStatus;
  runId: string | null;
  events: RunEvent[];
  /** The final event's verdict (null until done). */
  pass: boolean | null;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  start: (cases?: string[]) => Promise<void>;
  stop: () => void;
} {
  const [status, setStatus] = useState<RunStatus>("idle");
  const [runId, setRunId] = useState<string | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const start = useCallback(
    async (cases?: string[]) => {
      abort.current?.abort();
      const ac = new AbortController();
      abort.current = ac;
      setStatus("starting");
      setEvents([]);
      setError(null);
      setFinishedAt(null);
      setStartedAt(Date.now());
      try {
        const g = gateway();
        const r = kind === "showcase" ? await g.runShowcase() : await g.runRedteam(cases);
        setRunId(r.id);
        setStatus("running");
        let done = false;
        await g.streamRun(
          r.eventsUrl,
          (ev) => {
            setEvents((s) => [...s, ev]);
            if (ev.done) done = true;
          },
          { signal: ac.signal },
        );
        if (ac.signal.aborted) return;
        setFinishedAt(Date.now());
        if (done) setStatus("done");
        else {
          setStatus("error");
          setError("The event stream ended before the run finished. The run may still be going; check the tree and receipts.");
        }
      } catch (e) {
        if (ac.signal.aborted) return;
        setError(plainError(e));
        setStatus("error");
      }
    },
    [kind],
  );
  const stop = useCallback(() => {
    abort.current?.abort();
    setStatus((s) => (s === "running" || s === "starting" ? "idle" : s));
  }, []);
  const last = events[events.length - 1];
  return { status, runId, events, pass: last?.done ? last.pass : null, error, startedAt, finishedAt, start, stop };
}

/**
 * Policy assistant: text → caveat preview. The model only proposes; nothing is signed here. The human reviews
 * `result.plain` / `result.warnings` and signs the policy separately (setup wizard, or the CFO flow).
 *   idle → loading → ready | error
 */
export function usePolicyPreview(): {
  status: "idle" | "loading" | "ready" | "error";
  result: PolicyPreview | null;
  error: string | null;
  preview: (text: string, parent?: `0x${string}`) => Promise<PolicyPreview | null>;
  reset: () => void;
} {
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [result, setResult] = useState<PolicyPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const preview = useCallback(async (text: string, parent?: `0x${string}`) => {
    const t = text.trim();
    if (t.length < 3) {
      setError("Describe the budget in a sentence first.");
      setStatus("error");
      return null;
    }
    if (t.length > 1000) {
      setError("Keep it under 1,000 characters.");
      setStatus("error");
      return null;
    }
    const n = ++seq.current;
    setStatus("loading");
    setError(null);
    try {
      const r = await gateway().policyPreview({ text: t, ...(parent ? { parent } : {}) });
      if (n !== seq.current) return null;
      setResult(r);
      setStatus("ready");
      return r;
    } catch (e) {
      if (n !== seq.current) return null;
      setError(plainError(e));
      setStatus("error");
      return null;
    }
  }, []);
  return { status, result, error, preview, reset: () => (setStatus("idle"), setResult(null), setError(null)) };
}

/** The demo org's admin token (sessionStorage only). */
export function useAdminToken(): { token: string | null; setToken: (t: string | null) => void } {
  const [token, set] = useState<string | null>(null);
  useEffect(() => set(getAdminToken()), []);
  return { token, setToken: (t) => (setAdminToken(t), set(t)) };
}
