"use client";
/** Modal dialogs (native <dialog>: focus is trapped, Esc closes) and the kill-switch button with its confirm step. */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { TxResult } from "@quartermaster/api";
import { InlineError, TxLink } from "./primitives";
import { clock } from "./util";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export type DialogTone = "amber" | "accent" | "text";
const TOP: Record<DialogTone, string> = { amber: "var(--color-accent-700)", accent: "var(--color-accent)", text: "var(--color-text)" };

/** Modal shell. Clicking the backdrop or pressing Esc calls onClose. */
export function Dialog({ open, onClose, title, children, actions, tone = "amber", className }: { open: boolean; onClose: () => void; title: ReactNode; children?: ReactNode; actions?: ReactNode; tone?: DialogTone; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className={cx("dialog", className)}
      aria-labelledby={titleId}
      style={{ ["--qm-dialog-top" as string]: TOP[tone] }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        // A click on the <dialog> itself is either the backdrop or the dialog's own padding/gaps: close only when it
        // lands outside the dialog's box (the backdrop), so a stray click in the padding doesn't lose typed text.
        if (e.target !== e.currentTarget) return;
        const r = e.currentTarget.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!inside) onClose();
      }}
    >
      {open && (
        <>
          <h2 id={titleId}>{title}</h2>
          {children}
          {actions && <div className="dialog-actions">{actions}</div>}
        </>
      )}
    </dialog>
  );
}

/**
 * Yes/no confirmation, optionally asking for a reason. `onConfirm(reason)` runs on the confirm button; the dialog stays
 * open while `busy` and shows `error` if set, so the caller decides when to close (set `open` false).
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  busyLabel,
  tone = "amber",
  onConfirm,
  onCancel,
  reason,
  busy = false,
  error,
  children,
  confirmDisabled = false,
}: {
  open: boolean;
  title: ReactNode;
  body?: ReactNode;
  confirmLabel: string;
  busyLabel?: string;
  tone?: DialogTone;
  onConfirm: (reason: string) => void;
  onCancel: () => void;
  reason?: { label?: string; placeholder?: string; required?: boolean; maxLength?: number; initial?: string };
  busy?: boolean;
  error?: string | null;
  children?: ReactNode;
  /** Extra condition that keeps the confirm button disabled (e.g. a typed confirmation that doesn't match yet). */
  confirmDisabled?: boolean;
}) {
  const [text, setText] = useState(reason?.initial ?? "");
  const fieldId = useId();
  useEffect(() => {
    if (open) setText(reason?.initial ?? "");
  }, [open]);
  const missing = !!reason?.required && !text.trim();
  const btn = tone === "accent" ? "btn btn-danger" : tone === "text" ? "btn btn-outline" : "btn btn-primary";
  return (
    <Dialog
      open={open}
      onClose={busy ? () => {} : onCancel}
      title={title}
      tone={tone}
      actions={
        <>
          <button type="button" className={btn} disabled={busy || missing || confirmDisabled} onClick={() => onConfirm(text.trim())}>
            {busy ? (busyLabel ?? "Sending…") : confirmLabel}
          </button>
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </>
      }
    >
      {body && <p className="qm-dialog-body">{body}</p>}
      {children}
      {reason && (
        <div className="field">
          <label className="field-label" htmlFor={fieldId}>
            {reason.label ?? "Reason (saved with the transaction)"}
            {reason.required ? "" : " (optional)"}
          </label>
          <textarea
            id={fieldId}
            className="input"
            value={text}
            maxLength={reason.maxLength ?? 200}
            placeholder={reason.placeholder}
            onChange={(e) => setText(e.target.value)}
            aria-required={reason.required || undefined}
            style={{ background: "var(--color-bg)" }}
          />
        </div>
      )}
      <InlineError>{error}</InlineError>
    </Dialog>
  );
}

export type KillScope = "branch" | "agent" | "treasury";
/** Mirrors useKill().status ("confirming" is treated as idle: this button owns its own confirm step). */
export type KillButtonStatus = "idle" | "confirming" | "sending" | "done" | "error";

const KILL: Record<KillScope, { icon: string; verb: string; past: string; ing: string; cls: string; tone: DialogTone }> = {
  branch: { icon: "❄︎", verb: "Freeze", past: "Frozen", ing: "Freezing…", cls: "btn btn-outline", tone: "accent" },
  agent: { icon: "▲", verb: "Quarantine", past: "Quarantined", ing: "Quarantining…", cls: "btn btn-danger-outline", tone: "accent" },
  treasury: { icon: "■", verb: "Freeze", past: "Froze", ing: "Freezing everything…", cls: "btn btn-danger", tone: "accent" },
};

export function killCopy(scope: KillScope, target?: string): { label: string; title: string; body: string; cta: string } {
  const t = target ?? (scope === "treasury" ? "the whole treasury" : scope === "agent" ? "this agent" : "this branch");
  if (scope === "treasury")
    return { label: "Freeze everything", title: "Freeze the whole treasury?", body: "Every agent stops paying immediately, in one transaction. Settled payments are not reversed. You can unfreeze later.", cta: "Freeze everything" };
  if (scope === "agent") return { label: `Quarantine ${t}`, title: `Quarantine ${t}?`, body: `${t} can't pay anyone until you release it. Every chain this agent is in is refused.`, cta: "Quarantine" };
  return { label: `Freeze ${t}`, title: `Freeze ${t}?`, body: `${t} and every budget below it stop immediately, in one transaction. You can unfreeze later.`, cta: "Freeze" };
}

/**
 * Kill switch with its own confirm dialog (asks for a reason, saved with the guardian transaction).
 * Wire it to useKill().send: `onConfirm={(reason) => kill.send({ action: "tripDelegation", delegationHash, reason }, { node: label })}`
 * and pass `status`, `result` and `error` from the same hook (only for the switch that was used; see README).
 */
export function KillSwitchButton({
  scope,
  target,
  onConfirm,
  status = "idle",
  result,
  error,
  doneAt,
  disabled,
  className,
}: {
  scope: KillScope;
  /** Label of the branch or agent ("Growth"); ignored for the treasury. */
  target?: string;
  onConfirm: (reason: string) => void | Promise<unknown>;
  status?: KillButtonStatus;
  result?: TxResult | null;
  error?: string | null;
  /** When it took effect (ms or unix s); defaults to when `done` was first seen. */
  doneAt?: number | null;
  disabled?: boolean;
  className?: string;
}) {
  const k = KILL[scope];
  const copy = killCopy(scope, target);
  const [open, setOpen] = useState(false);
  const [seenAt, setSeenAt] = useState<number | null>(null);
  useEffect(() => {
    if (status === "done" && seenAt === null) setSeenAt(Date.now());
    if (status !== "done" && seenAt !== null) setSeenAt(null);
  }, [status, seenAt]);
  const sending = status === "sending";
  const done = status === "done";
  return (
    <div className={cx("qm-kill", className)}>
      {!done && (
        <button type="button" className={cx(k.cls, "qm-kill-btn")} disabled={disabled || sending} onClick={() => setOpen(true)} aria-busy={sending || undefined}>
          {sending ? (
            k.ing
          ) : (
            <>
              <span aria-hidden="true">{k.icon}</span> {copy.label}
            </>
          )}
        </button>
      )}
      {done && (
        <div className="qm-kill-done" role="status">
          <strong>
            <span aria-hidden="true">{k.icon}</span> {k.past} {scope === "treasury" ? "the whole treasury" : target} at <span suppressHydrationWarning>{clock(doneAt ?? seenAt ?? Date.now())}</span>
          </strong>
          <TxLink tx={result?.tx} explorerUrl={result?.explorerUrl} />
          {result?.status === "submitted" && <span className="qm-muted-sm">Submitted; waiting for the block.</span>}
        </div>
      )}
      {status === "error" && error && <InlineError>{error}</InlineError>}
      <ConfirmDialog
        open={open}
        title={copy.title}
        body={copy.body}
        confirmLabel={copy.cta}
        tone={k.tone}
        reason={{ required: true, placeholder: "e.g. Repeated refused payments to an unverified payee", maxLength: 200 }}
        onCancel={() => setOpen(false)}
        onConfirm={(reason) => {
          setOpen(false);
          void onConfirm(reason);
        }}
      />
    </div>
  );
}
