"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { plainError } from "@/lib/format";

export interface Polled<T> {
  data: T | undefined;
  /** Plain-language error from the last attempt (data from an earlier success is kept). */
  error: string | null;
  /** True until the first answer (success or error). */
  loading: boolean;
  /** True when the last attempt failed but `data` is from an earlier success. */
  stale: boolean;
  /** ms since epoch of the last successful fetch. */
  updatedAt: number | null;
  refresh: () => Promise<void>;
}

/**
 * Fetch now and then every `intervalMs` (null = once). Pauses while the tab is hidden, never overlaps requests,
 * and keeps the last good data on errors.
 */
export function usePoll<T>(fn: () => Promise<T>, intervalMs: number | null): Polled<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const inflight = useRef(false);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const v = await fnRef.current();
      if (!alive.current) return;
      setData(v);
      setError(null);
      setUpdatedAt(Date.now());
    } catch (e) {
      if (alive.current) setError(plainError(e));
    } finally {
      inflight.current = false;
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    if (intervalMs === null) return () => void (alive.current = false);
    const id = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") void refresh();
    }, intervalMs);
    const onVis = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive.current = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [intervalMs, refresh]);

  return { data, error, loading, stale: Boolean(error && data !== undefined), updatedAt, refresh };
}
