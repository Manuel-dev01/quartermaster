"use client";
/**
 * Hooks for the console screens (overview, tree, receipts, alerts) on the gateway's additive routes:
 *   useStats()        GET /api/stats (polled), "today" in the viewer's time zone
 *   useLineage(id)    GET /api/receipts/:id/lineage (once per receipt)
 *   useReset()        POST /api/kill/reset (admin): undo a kill switch; idle → sending → done | error
 *   useRevoke()       POST /api/revoke (admin): revoke a delegation for good; idle → sending → done | error
 *   useScreenPreview  ?state=loading|empty|error|stale for design review and screenshots (never changes data)
 */
import { useCallback, useEffect, useState } from "react";
import type { Lineage, ResetRequest, Stats, TxResult } from "@quartermaster/api";
import { gateway } from "@/lib/api";
import { plainError } from "@/lib/format";
import { usePoll, type Polled } from "./usePoll";

export const STATS_POLL_MS = 10_000;

export function useStats(): Polled<Stats> & { stats: Stats | undefined } {
  const p = usePoll(() => gateway().stats({ tzOffset: new Date().getTimezoneOffset() }), STATS_POLL_MS);
  return { ...p, stats: p.data };
}

export function useLineage(receiptId: string | null): { lineage: Lineage | null; loading: boolean; error: string | null; retry: () => void } {
  const [state, setState] = useState<{ id: string | null; lineage: Lineage | null; error: string | null; loading: boolean }>({ id: null, lineage: null, error: null, loading: false });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!receiptId) return void setState({ id: null, lineage: null, error: null, loading: false });
    let alive = true;
    setState({ id: receiptId, lineage: null, error: null, loading: true });
    gateway()
      .lineage(receiptId)
      .then((l) => alive && setState({ id: receiptId, lineage: l, error: null, loading: false }))
      .catch((e: unknown) => alive && setState({ id: receiptId, lineage: null, error: plainError(e), loading: false }));
    return () => {
      alive = false;
    };
  }, [receiptId, nonce]);
  return { lineage: state.id === receiptId ? state.lineage : null, loading: state.loading, error: state.error, retry: () => setNonce((n) => n + 1) };
}

export type ResetStatus = "idle" | "sending" | "done" | "error";

/** Undo a kill switch. `pending` is the request in flight or last sent, so several undo buttons can share one hook. */
export function useReset(): {
  status: ResetStatus;
  pending: ResetRequest | null;
  result: TxResult | null;
  error: string | null;
  send: (r: ResetRequest) => Promise<TxResult | null>;
  clear: () => void;
} {
  const [status, setStatus] = useState<ResetStatus>("idle");
  const [pending, setPending] = useState<ResetRequest | null>(null);
  const [result, setResult] = useState<TxResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const send = useCallback(async (r: ResetRequest) => {
    setPending(r);
    setResult(null);
    setError(null);
    setStatus("sending");
    try {
      const out = await gateway().resetKill(r);
      setResult(out);
      if (out.status === "failed") {
        setError("The treasury's reset transaction failed on chain. Nothing was unfrozen.");
        setStatus("error");
      } else setStatus("done");
      return out;
    } catch (e) {
      setError(plainError(e));
      setStatus("error");
      return null;
    }
  }, []);
  return { status, pending, result, error, send, clear: () => (setStatus("idle"), setPending(null), setResult(null), setError(null)) };
}

/** Revoke a delegation for good. `pending` is the delegation hash in flight or last sent. */
export function useRevoke(): {
  status: ResetStatus;
  pending: string | null;
  result: TxResult | null;
  error: string | null;
  send: (delegationHash: string) => Promise<TxResult | null>;
  clear: () => void;
} {
  const [status, setStatus] = useState<ResetStatus>("idle");
  const [pending, setPending] = useState<string | null>(null);
  const [result, setResult] = useState<TxResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const send = useCallback(async (delegationHash: string) => {
    setPending(delegationHash.toLowerCase());
    setResult(null);
    setError(null);
    setStatus("sending");
    try {
      const out = await gateway().revoke({ delegationHash: delegationHash as `0x${string}` });
      setResult(out);
      if (out.status === "failed") {
        setError("The revocation transaction failed on chain. The budget wasn't revoked.");
        setStatus("error");
      } else setStatus("done");
      return out;
    } catch (e) {
      setError(plainError(e));
      setStatus("error");
      return null;
    }
  }, []);
  return { status, pending, result, error, send, clear: () => (setStatus("idle"), setPending(null), setResult(null), setError(null)) };
}

/** Same request? (for wiring one useReset to several buttons) */
export function sameReset(a: ResetRequest | null, b: ResetRequest): boolean {
  if (!a || a.action !== b.action) return false;
  if (a.action === "resetDelegation" && b.action === "resetDelegation") return a.delegationHash.toLowerCase() === b.delegationHash.toLowerCase();
  if (a.action === "releaseAgent" && b.action === "releaseAgent") return a.agent.toLowerCase() === b.agent.toLowerCase();
  return true;
}

export type ScreenPreview = "live" | "loading" | "empty" | "error" | "stale";

/**
 * `?state=loading|empty|error|stale` forces a screen's state for design review and screenshots, like the design's
 * "Preview state" switch. Read after mount, so the server render and hydration always match the live view.
 */
export function useScreenPreview(): ScreenPreview {
  const [v, setV] = useState<ScreenPreview>("live");
  useEffect(() => {
    try {
      const s = new URLSearchParams(window.location.search).get("state");
      if (s === "loading" || s === "empty" || s === "error" || s === "stale") setV(s);
    } catch {
      /* no URL: live */
    }
  }, []);
  return v;
}
