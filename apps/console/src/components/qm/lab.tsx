"use client";
/**
 * Pieces shared by the Lab and Directory screens (red team, policy, setup, vendors, developers): a segmented
 * radio group, tabs, a copyable code block, a callout and a labelled progress bar. Props only. Styles in lab.css.
 */
import { useId, useRef, type KeyboardEvent, type ReactNode } from "react";
import { CopyButton } from "./primitives";
import "./lab.css";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** Arrow / Home / End navigation across a row of buttons (roving tabindex). */
function moveFocus(e: KeyboardEvent<HTMLElement>, count: number, index: number, go: (i: number) => void) {
  const next = e.key === "ArrowRight" || e.key === "ArrowDown" ? (index + 1) % count : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (index - 1 + count) % count : e.key === "Home" ? 0 : e.key === "End" ? count - 1 : -1;
  if (next < 0) return;
  e.preventDefault();
  go(next);
}

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
}

/** Segmented control ("All · Verified · Unverified"): a radiogroup with arrow-key navigation. */
export function Segmented<T extends string>({ label, options, value, onChange, className }: { label: string; options: SegmentOption<T>[]; value: T; onChange: (v: T) => void; className?: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const cur = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <div role="radiogroup" aria-label={label} className={cx("qm-seg", className)}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={i === cur ? 0 : -1}
          className="qm-seg-opt"
          onClick={() => onChange(o.value)}
          onKeyDown={(e) =>
            moveFocus(e, options.length, i, (n) => {
              onChange(options[n]!.value);
              refs.current[n]?.focus();
            })
          }
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Tabs with panels (WAI-ARIA tabs pattern, automatic activation). `children(active)` renders the active panel. */
export function Tabs<T extends string>({ label, tabs, value, onChange, children, className }: { label: string; tabs: SegmentOption<T>[]; value: T; onChange: (v: T) => void; children: ReactNode; className?: string }) {
  const id = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const cur = Math.max(0, tabs.findIndex((t) => t.value === value));
  return (
    <div className={cx("qm-tabs", className)}>
      <div role="tablist" aria-label={label} className="qm-tablist">
        {tabs.map((t, i) => (
          <button
            key={t.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            id={`${id}-tab-${t.value}`}
            type="button"
            role="tab"
            aria-selected={t.value === value}
            aria-controls={`${id}-panel`}
            tabIndex={i === cur ? 0 : -1}
            className="qm-tab"
            onClick={() => onChange(t.value)}
            onKeyDown={(e) =>
              moveFocus(e, tabs.length, i, (n) => {
                onChange(tabs[n]!.value);
                refs.current[n]?.focus();
              })
            }
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${value}`} className="qm-tabpanel">
        {children}
      </div>
    </div>
  );
}

/** A labelled, copyable code snippet. The <pre> scrolls sideways on small screens and is keyboard-focusable. */
export function CodeBlock({ label, code, note, className }: { label: ReactNode; code: string; note?: ReactNode; className?: string }) {
  const id = useId();
  return (
    <div className={cx("qm-code", className)}>
      <div className="qm-code-head">
        <span id={`${id}-l`} className="qm-code-label">
          {label}
        </span>
        <CopyButton text={code} what="snippet" />
      </div>
      <pre tabIndex={0} aria-labelledby={`${id}-l`} className="qm-code-pre">
        <code>{code}</code>
      </pre>
      {note && <span className="qm-muted-sm">{note}</span>}
    </div>
  );
}

export type CalloutTone = "accent" | "amber" | "neutral";

/**
 * Bordered note with a coloured left edge (policy warnings, "That's a guardian action", wallet notices). The tone
 * is also spelled out by `icon` and the title, never by colour alone. `live` adds role="alert" (for new problems).
 */
export function Callout({ tone = "neutral", icon, title, children, action, live = false, className }: { tone?: CalloutTone; icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode; live?: boolean; className?: string }) {
  return (
    <div className={cx("qm-callout", className)} data-tone={tone} role={live ? "alert" : undefined}>
      <strong className="qm-callout-title">
        {icon && <span aria-hidden="true">{icon} </span>}
        {title}
      </strong>
      {children && <div className="qm-callout-body">{children}</div>}
      {action && <div className="qm-row-gap">{action}</div>}
    </div>
  );
}

/** Thin progress bar with an accessible name and value ("3 of 9 cases done"). */
export function ProgressBar({ value, max, label, valueText }: { value: number; max: number; label: string; valueText?: string }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div className="qm-progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} aria-valuetext={valueText}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

export type StepState = "waiting" | "current" | "busy" | "done" | "error";
const STEP_TAG: Record<StepState, string> = { waiting: "WAITING", current: "YOUR TURN", busy: "IN PROGRESS", done: "DONE ✓", error: "ERROR" };

/** One numbered step of a vertical wizard (setup). The tag says the state in words; the dot repeats it. */
export function WizardStep({ n, title, state, tag, children, last = false }: { n: number; title: ReactNode; state: StepState; tag?: string; children?: ReactNode; last?: boolean }) {
  return (
    <li className="qm-step" data-state={state} aria-current={state === "current" || state === "busy" || state === "error" ? "step" : undefined}>
      <div className="qm-step-rail" aria-hidden="true">
        <span className="qm-step-dot">{state === "done" ? "✓" : state === "error" ? "!" : n}</span>
        {!last && <span className="qm-step-line" />}
      </div>
      <div className="qm-step-body">
        <div className="qm-step-head">
          <h2 className="qm-step-title">
            <span className="sr-only">Step {n}: </span>
            {title}
          </h2>
          <span className="qm-step-tag">{tag ?? STEP_TAG[state]}</span>
        </div>
        {children}
      </div>
    </li>
  );
}
