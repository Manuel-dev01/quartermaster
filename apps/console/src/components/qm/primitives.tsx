"use client";
/** Small shared pieces: labels, money, addresses, tx links, timers, sections, stats and the loading / empty / error states. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { countdown, explorerAddress, formatAtomic, relativeTime, shortAddress } from "@/lib/format";
import { amount3, clock, toMs } from "./util";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** Mono uppercase label ("RULES", "BLOCKED BY THE CHAIN"). */
export function Kicker({ children, tone = "muted", className }: { children: ReactNode; tone?: "muted" | "amber" | "accent"; className?: string }) {
  return (
    <span className={cx("qm-kicker", className)} data-tone={tone}>
      {children}
    </span>
  );
}

/**
 * Atomic tUSD8 → display amount ("10000" → "0.010"). BigInt only, via format.ts. Without `unit` the unit is still
 * read out to screen readers. `null` (no cap) shows `nullText`.
 */
export function Amount({ value, unit = false, nullText = "no cap", className }: { value: string | bigint | null | undefined; unit?: boolean; nullText?: string; className?: string }) {
  if (value === null || value === undefined || value === "") return <span className={cx("qm-num", className)}>{nullText}</span>;
  return (
    <span className={cx("qm-num", className)} title={`${formatAtomic(value)} tUSD8`}>
      {amount3(value)}
      {unit ? <span className="qm-unit"> tUSD8</span> : <span className="sr-only"> tUSD8</span>}
    </span>
  );
}

/** Copies `text`; says "Copied" for a moment (announced politely). */
export function CopyButton({ text, label = "Copy", what, className }: { text: string; label?: string; what?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (t.current && clearTimeout(t.current)), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } finally {
        ta.remove();
      }
    }
    setCopied(true);
    if (t.current) clearTimeout(t.current);
    t.current = setTimeout(() => setCopied(false), 1400);
  };
  return (
    <button type="button" className={cx("btn btn-ghost qm-copy", className)} onClick={() => void copy()} aria-label={copied ? undefined : what ? `${label} ${what}` : undefined}>
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}

/** Short address with a copy button; links to the explorer when `explorer` (Org.explorer) is set. */
export function Addr({ address, label, explorer, copy = true, className }: { address: string; label?: string; explorer?: string | null; copy?: boolean; className?: string }) {
  const href = explorerAddress(explorer, address);
  const text = label ?? shortAddress(address);
  return (
    <span className={cx("qm-addr", className)}>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" className="mono" title={address}>
          {text}
          <span className="sr-only"> (opens the explorer)</span>
        </a>
      ) : (
        <span className="mono" title={address}>
          {text}
        </span>
      )}
      {copy && <CopyButton text={address} what="address" />}
    </span>
  );
}

/**
 * Transaction link: "0x5ad1…fe01 ↗" to the explorer, or the short hash plus "no explorer on this chain" (a local fork).
 * Renders `none` when there is no tx.
 */
export function TxLink({ tx, explorerUrl, label, none = null, copy = false, className }: { tx: string | null | undefined; explorerUrl: string | null | undefined; label?: string; none?: ReactNode; copy?: boolean; className?: string }) {
  if (!tx) return <>{none}</>;
  const short = shortAddress(tx, 6, 4);
  return (
    <span className={cx("qm-tx", className)}>
      {explorerUrl ? (
        <a href={explorerUrl} target="_blank" rel="noreferrer" title={tx}>
          {label ? `${label} · ${short}` : short} <span aria-hidden="true">↗</span>
          <span className="sr-only"> (opens the explorer)</span>
        </a>
      ) : (
        <span title={tx}>
          {label ? `${label} · ${short}` : short} <span className="qm-tx-note">· no explorer on this chain</span>
        </span>
      )}
      {copy && <CopyButton text={tx} what="transaction hash" />}
    </span>
  );
}

/**
 * Live countdown to `until` (unix seconds, ms, ISO or Date). `format="clock"` ticks mm:ss every second;
 * `format="words"` says "in 9 min" and updates every 15 s. Calls `onExpire` once when it reaches zero.
 */
export function Countdown({ until, format = "clock", expiredText = "expired", onExpire, className }: { until: number | string | Date | null | undefined; format?: "clock" | "words"; expiredText?: string; onExpire?: () => void; className?: string }) {
  const ms = toMs(until);
  const [now, setNow] = useState(() => Date.now());
  const fired = useRef(false);
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), format === "clock" ? 1_000 : 15_000);
    return () => clearInterval(id);
  }, [format]);
  const expired = ms !== null && now >= ms;
  useEffect(() => {
    if (expired && !fired.current) {
      fired.current = true;
      onExpireRef.current?.();
    }
    if (!expired) fired.current = false;
  }, [expired]);
  if (ms === null) return null;
  const text = expired ? expiredText : format === "clock" ? countdown(ms / 1000, now) : relativeTime(ms / 1000, now);
  return (
    <time className={cx("qm-num", "qm-countdown", className)} dateTime={new Date(ms).toISOString()} data-expired={expired || undefined} role="timer" suppressHydrationWarning>
      {text}
    </time>
  );
}

/** Local clock time ("10:16") as a <time>, safe across server/browser time zones. */
export function Time({ at, seconds = false, className }: { at: number | string | Date | null | undefined; seconds?: boolean; className?: string }) {
  const ms = toMs(at);
  if (ms === null) return null;
  return (
    <time className={cx("qm-time", className)} dateTime={new Date(ms).toISOString()} suppressHydrationWarning>
      {clock(ms, seconds)}
    </time>
  );
}

/** Titled block with the console's rule under the heading ("Recent alerts … All alerts"). */
export function Section({ title, id, action, level = 2, children, className }: { title: ReactNode; id?: string; action?: ReactNode; level?: 2 | 3; children?: ReactNode; className?: string }) {
  const H = level === 2 ? "h2" : "h3";
  const hid = id ? `${id}-h` : undefined;
  return (
    <section className={cx("qm-section", className)} id={id} aria-labelledby={hid}>
      <div className="qm-section-head">
        <H id={hid} className="qm-section-title">
          {title}
        </H>
        {action && <div className="qm-section-action">{action}</div>}
      </div>
      {children}
    </section>
  );
}

/** Grid of Stat tiles with shared hairlines. */
export function StatGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("qm-stats", className)}>{children}</div>;
}

/** Overview number: label, big serif value, note. */
export function Stat({ label, value, note, noteTone = "muted" }: { label: ReactNode; value: ReactNode; note?: ReactNode; noteTone?: "muted" | "amber" | "accent" }) {
  return (
    <div className="qm-stat">
      <span className="qm-stat-label">{label}</span>
      <span className="qm-stat-value">{value}</span>
      {note && (
        <span className="qm-stat-note" data-tone={noteTone}>
          {note}
        </span>
      )}
    </div>
  );
}

/** Full-width notice, e.g. "❄︎ Growth branch is frozen." */
export function Banner({ icon, title, children, tone = "neutral" }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; tone?: "neutral" | "amber" | "accent" }) {
  return (
    <div className="qm-banner" data-tone={tone} role="status">
      <strong>
        {icon && <span aria-hidden="true">{icon} </span>}
        {title}
      </strong>
      {children && <span className="qm-banner-body">{children}</span>}
    </div>
  );
}

/** Skeleton while the first poll is in flight. */
export function LoadingState({ label = "Reading the chain…", stats = 0, rows = 3 }: { label?: string; stats?: number; rows?: number }) {
  return (
    <div className="qm-loading" role="status">
      {stats > 0 && (
        <div className="qm-loading-stats" aria-hidden="true">
          {Array.from({ length: stats }, (_, i) => (
            <div key={i} className="qm-skel" style={{ height: 84 }} />
          ))}
        </div>
      )}
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="qm-skel" aria-hidden="true" style={{ height: 44, opacity: 1 - i * 0.25 }} />
      ))}
      <span className="qm-muted-sm">{label}</span>
    </div>
  );
}

/** Nothing here yet, with one next step. */
export function EmptyState({ title, body, action }: { title: ReactNode; body?: ReactNode; action?: ReactNode }) {
  return (
    <div className="qm-empty">
      <h2>{title}</h2>
      {body && <p>{body}</p>}
      {action && <div>{action}</div>}
    </div>
  );
}

/** A read failed. The default body reassures that nothing changed (true for every read). */
export function ErrorState({
  title,
  body = "Your funds and rules are unaffected; nothing was changed. Check your connection and try again.",
  onRetry,
  extra,
}: {
  title: ReactNode;
  body?: ReactNode;
  onRetry?: () => void;
  extra?: ReactNode;
}) {
  return (
    <div className="qm-error" role="alert">
      <h2>{title}</h2>
      {body && <p>{body}</p>}
      {(onRetry || extra) && (
        <div className="qm-row-gap">
          {onRetry && (
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              Try again
            </button>
          )}
          {extra}
        </div>
      )}
    </div>
  );
}

/** One-line note for a Polled<T> whose last refresh failed but still shows older data. */
export function StaleNote({ stale, updatedAt, error }: { stale: boolean; updatedAt: number | null; error?: string | null }) {
  if (!stale) return null;
  return (
    <p className="qm-stale" role="status">
      <span aria-hidden="true">◌ </span>
      Couldn&apos;t refresh{error ? `: ${error}` : "."} Showing what we had at <Time at={updatedAt} seconds />.
    </p>
  );
}

/** Inline plain-language error for an action ("Couldn't approve: …"). */
export function InlineError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p className="qm-inline-error" role="alert">
      <span aria-hidden="true">✕ </span>
      {children}
    </p>
  );
}
