"use client";
/** Data cards and rows bound to @quartermaster/api shapes: tree node, receipt, refusal, approval, alert. */
import { useState, type ReactNode } from "react";
import type { Alert, Approval, Receipt, TreeNode, Vendor } from "@quartermaster/api";
import { NODE_STATUS_TEXT, explorerTx, expiryText, shortHash } from "@/lib/format";
import { ConfirmDialog } from "./dialog";
import { Amount, Countdown, InlineError, Kicker, Time, TxLink } from "./primitives";
import { FinalityChip, StatusChip, VerifiedBadge } from "./status";
import { amount3, cap1, dayClock, payeeName, perText, refusalCopy, reputationOf } from "./util";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export const NODE_KIND_LABEL: Record<TreeNode["kind"], string> = { root: "TREASURY", grant: "BUDGET", approval: "ONE-TIME APPROVAL", leaf: "PAYMENT" };

/** Percentage of the cap still unspent (0..100), or null without a cap. */
export function remainingPct(n: Pick<TreeNode, "cap" | "remaining">): number | null {
  if (!n.cap || n.cap === "0" || n.remaining === null) return null;
  const p = Number((BigInt(n.remaining) * 10_000n) / BigInt(n.cap)) / 100;
  return Math.max(0, Math.min(100, p));
}

/**
 * One budget in the tree (Components design, "Tree node"). A <button> with aria-pressed when `onSelect` is given.
 * The bar shows what's left; the line under it is the status reason, or the expiry for an active budget.
 */
export function TreeNodeCard({ node, selected = false, onSelect, className }: { node: TreeNode; selected?: boolean; onSelect?: (id: string) => void; className?: string }) {
  const pct = remainingPct(node);
  const per = perText(node.period);
  const reason = node.statusReason ?? (node.status === "active" ? (node.expiresAt ? expiryText(node.expiresAt) : "") : NODE_STATUS_TEXT[node.status]);
  const inner = (
    <>
      <span className="qm-node-top">
        <span className="qm-kicker qm-kicker-xs">{NODE_KIND_LABEL[node.kind]}</span>
        <StatusChip status={node.status} />
      </span>
      <span className="qm-node-name">{node.delegateLabel}</span>
      <span className="qm-node-from">
        from {node.delegatorLabel}
        {per ? ` · ${per}` : ""}
      </span>
      {pct !== null && (
        <span className="qm-bar" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </span>
      )}
      <span className="qm-node-left">
        {node.cap === null ? (
          "No cap"
        ) : (
          <>
            <Amount value={node.remaining ?? "0"} /> left of <Amount value={node.cap} />
          </>
        )}
      </span>
      {reason && (
        <span className="qm-node-reason" suppressHydrationWarning>
          {reason}
        </span>
      )}
    </>
  );
  const props = { className: cx("qm-node", className), "data-status": node.status, "data-selected": selected || undefined };
  return onSelect ? (
    <button type="button" {...props} aria-pressed={selected} onClick={() => onSelect(node.id)}>
      {inner}
    </button>
  ) : (
    <div {...props}>{inner}</div>
  );
}

/**
 * One payment in a feed or the ledger (Components design, "Receipt row"). `onOpen` makes "agent → payee" a button
 * for a detail drawer. Receipt.purpose is a hash on the wire; pass `purposeText` when you have the words.
 */
export function ReceiptRow({
  receipt: r,
  onOpen,
  selected = false,
  showDate = false,
  showPurpose = true,
  purposeText,
  className,
}: {
  receipt: Receipt;
  onOpen?: (id: string) => void;
  selected?: boolean;
  showDate?: boolean;
  showPurpose?: boolean;
  purposeText?: string | null;
  className?: string;
}) {
  const pending = r.stage === "signed" || r.stage === "submitted";
  const who = (
    <>
      <strong>{cap1(r.agent)}</strong> <span aria-hidden="true">→</span>
      <span className="sr-only">paid</span> {payeeName(r.payeeLabel)}
    </>
  );
  return (
    <div className={cx("qm-rrow", className)} data-selected={selected || undefined} data-stage={r.stage}>
      <span className="qm-rrow-time" suppressHydrationWarning>
        {showDate ? dayClock(r.createdAt) : <Time at={r.createdAt} />}
      </span>
      {onOpen ? (
        <button type="button" className="qm-rrow-who qm-linkbtn" onClick={() => onOpen(r.id)} aria-pressed={selected}>
          {who}
        </button>
      ) : (
        <span className="qm-rrow-who">{who}</span>
      )}
      <span className="qm-rrow-amt">
        <Amount value={r.amount} />
      </span>
      {showPurpose && (
        <span className="qm-rrow-purpose">
          {purposeText ? (
            purposeText
          ) : r.purpose ? (
            <span className="mono" title={`Purpose tag ${r.purpose}`}>
              tag {shortHash(r.purpose)}
            </span>
          ) : (
            <span className="qm-dim">No purpose tag</span>
          )}
        </span>
      )}
      <span className="qm-rrow-fin">
        <FinalityChip stage={r.stage} />
      </span>
      <span className="qm-rrow-tx">
        <TxLink tx={r.tx} explorerUrl={r.explorerUrl} none={<span className="qm-dim">no tx yet</span>} />
      </span>
      {pending && <span className="qm-rrow-pending">Still settling. Don&apos;t pay again.</span>}
      {r.stage === "failed" && <span className="qm-rrow-pending" data-bad>{r.stageText}</span>}
    </div>
  );
}

export type RefusalLayer = "browser" | "vendor" | "facilitator" | "chain";
const LAYER_KICKER: Record<RefusalLayer, string> = {
  chain: "BLOCKED BY THE CHAIN",
  facilitator: "BLOCKED BY THE CHAIN'S RULES · SIMULATED, NO GAS SPENT",
  vendor: "REFUSED BY THE VENDOR",
  browser: "STOPPED BEFORE SENDING",
};

/**
 * Full refusal (Components design, "Refusal card"). Heading and rule come from refusalCopy(code, reason) unless given.
 * Binds to AttackRun ({attempt, reason, layer, code}), PaymentRun ({reason, layer}) or an Alert.
 */
export function RefusalCard({
  reason,
  code,
  layer,
  title,
  tried,
  rule,
  budget,
  tx,
  explorerUrl,
  className,
}: {
  /** Plain-language refusal text from the facilitator / vendor / chain (shown as the detail line). */
  reason?: string | null;
  code?: string | null;
  layer?: RefusalLayer | null;
  title?: string;
  /** What was attempted ("Pay 0.005 tUSD8 to ShadyData"). */
  tried?: ReactNode;
  rule?: ReactNode;
  /** e.g. "Unchanged · 0.032 left" */
  budget?: ReactNode;
  tx?: string | null;
  explorerUrl?: string | null;
  className?: string;
}) {
  const copy = refusalCopy(code, reason);
  const kicker = layer ? LAYER_KICKER[layer] : tx ? LAYER_KICKER.chain : "REFUSED";
  return (
    <article className={cx("qm-refusal", className)}>
      <header className="qm-refusal-head">
        <Kicker tone="accent">
          <span aria-hidden="true">✕ </span>
          {kicker}
        </Kicker>
        <h3 className="qm-refusal-title">{title ?? copy.headline}</h3>
      </header>
      <dl className="qm-refusal-body">
        {tried && (
          <div>
            <dt>You tried</dt>
            <dd>{tried}</dd>
          </div>
        )}
        <div>
          <dt>Rule that held</dt>
          <dd>{rule ?? copy.rule}</dd>
        </div>
        {budget && (
          <div>
            <dt>Your budget</dt>
            <dd>{budget}</dd>
          </div>
        )}
        {reason && (
          <div>
            <dt>Exact answer</dt>
            <dd className="qm-refusal-reason">{reason}</dd>
          </div>
        )}
      </dl>
      <div className="qm-refusal-foot">
        <TxLink
          tx={tx}
          explorerUrl={explorerUrl}
          label="On-chain record"
          none={<span className="qm-dim">No transaction: it was refused before reaching the chain, so no gas was spent.</span>}
        />
      </div>
    </article>
  );
}

/** Compact refusal for feeds and logs: BLOCKED tag, one line, tx. */
export function RefusalRow({ reason, code, text, tx, explorerUrl, className }: { reason?: string | null; code?: string | null; text?: ReactNode; tx?: string | null; explorerUrl?: string | null; className?: string }) {
  return (
    <div className={cx("qm-refusal-row", className)}>
      <span className="qm-tag-blocked">BLOCKED</span>
      <span className="qm-refusal-row-text" title={reason ?? undefined}>
        {text ?? refusalCopy(code, reason).headline.replace(/\.$/, "")}
      </span>
      <TxLink tx={tx} explorerUrl={explorerUrl} className="qm-refusal-row-tx" />
    </div>
  );
}

export type ApprovalResult = { ok: boolean; text: string; delegationHash?: string | null; tx?: string | null };

const APPROVAL_STATE: Record<Approval["status"], string> = { pending: "PENDING", approved: "APPROVED", rejected: "REJECTED", expired: "EXPIRED", used: "USED" };

/**
 * One request over an agent's limits (Components design, "Approval card"). Binds to useApprovals(): pass
 * `busy={busy[a.id]}`, `result={results[a.id]}`, `onApprove={(id) => approve(id)}`, `onReject={reject}`.
 * Both actions confirm in a dialog first (set `confirm={false}` to skip).
 */
export function ApprovalCard({
  approval: a,
  vendor,
  verified,
  busy,
  result,
  explorer,
  onApprove,
  onReject,
  confirm = true,
  askReason = false,
  className,
}: {
  approval: Approval;
  vendor?: Vendor | null;
  /** Overrides vendor.verified (e.g. escrow hires are always to a verified agent). */
  verified?: boolean;
  busy?: "approving" | "rejecting" | null;
  result?: ApprovalResult | null;
  /** Org.explorer, to link result.tx. */
  explorer?: string | null;
  onApprove?: (id: string) => void | Promise<unknown>;
  /** Called with the reason when `askReason` is set (saved with the rejection). */
  onReject?: (id: string, reason?: string) => void | Promise<unknown>;
  confirm?: boolean;
  /** Ask for a reason in the reject dialog (the design's "Reason (saved with the transaction)"). */
  askReason?: boolean;
  className?: string;
}) {
  const [ask, setAsk] = useState<null | "approve" | "reject">(null);
  const pending = a.status === "pending";
  const isVerified = verified ?? vendor?.verified;
  const payee = vendor?.name ?? payeeName(a.payeeLabel);
  const amt = amount3(a.amount);
  const act = (kind: "approve" | "reject") => {
    if (confirm) setAsk(kind);
    else void (kind === "approve" ? onApprove : onReject)?.(a.id);
  };
  const resultTitle = result ? (result.ok ? (a.status === "rejected" ? "Rejected" : "Approved once") : "Didn't go through") : a.status === "approved" ? "Approved" : a.status === "used" ? "Approved and used" : a.status === "rejected" ? "Rejected" : a.status === "expired" ? "Expired" : "";
  const resultBody = result?.text ?? (a.status === "used" ? "The one-time permission was used for this payment." : a.status === "expired" ? "Nobody approved it in time. Nothing was paid." : a.status === "rejected" ? "The agent can't make this payment." : a.status === "approved" ? "A one-time permission exists for this exact payee and amount." : "");
  const resultTx = result?.tx ?? null;
  const txUrl = explorerTx(explorer, resultTx);
  return (
    <article className={cx("qm-approval", className)} data-status={a.status}>
      <div className="qm-approval-main">
        <div className="qm-approval-meta">
          <span>{a.kind === "escrow" ? "ESCROW HIRE" : "PAYMENT OVER LIMIT"}</span>
          <span>{APPROVAL_STATE[a.status]}</span>
        </div>
        <div className="qm-approval-ask">
          <span>
            <strong>{cap1(a.requestedBy)}</strong> asks to pay
          </span>
          <span className="qm-approval-amt">
            <Amount value={a.amount} />
          </span>
        </div>
        <div className="qm-approval-payee">
          <span className="qm-approval-payee-name">{payee}</span>
          {isVerified !== undefined && <VerifiedBadge verified={isVerified} score={reputationOf(vendor)} reason={vendor?.verifiedReason} blocked={!isVerified} />}
        </div>
        <div className="qm-approval-why">
          <span className="qm-dim">Why it&apos;s here: </span>
          {a.reason}
        </div>
      </div>
      {pending && !(result && result.ok) && (
        <div className="qm-approval-actions">
          <button type="button" className="btn btn-primary" onClick={() => act("approve")} disabled={!!busy || !onApprove}>
            {busy === "approving" ? "Approving…" : "Approve once"}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => act("reject")} disabled={!!busy || !onReject}>
            {busy === "rejecting" ? "Rejecting…" : "Reject"}
          </button>
          {a.expiresAt && (
            <span className="qm-muted-sm">
              Request expires <Countdown until={a.expiresAt} format="words" />
            </span>
          )}
          {result && !result.ok && <InlineError>{result.text}</InlineError>}
        </div>
      )}
      {(!pending || (result && result.ok)) && (
        <div className="qm-approval-result" role="status">
          <strong data-ok={(result?.ok ?? (a.status === "approved" || a.status === "used")) || undefined}>{resultTitle}</strong>
          {resultBody && <span>{resultBody}</span>}
          <TxLink tx={resultTx} explorerUrl={txUrl} />
          {!resultTx && result?.delegationHash && (
            <span className="mono qm-dim" title={result.delegationHash}>
              delegation {shortHash(result.delegationHash)}
            </span>
          )}
        </div>
      )}
      <ConfirmDialog
        open={ask === "approve"}
        title={`Approve ${amt} to ${payee}?`}
        body={`This creates a one-time permission: ${payee} only, exactly ${amt} tUSD8, valid for 10 minutes. It can't be reused or increased.`}
        confirmLabel="Approve once"
        tone="amber"
        onCancel={() => setAsk(null)}
        onConfirm={() => {
          setAsk(null);
          void onApprove?.(a.id);
        }}
      />
      <ConfirmDialog
        open={ask === "reject"}
        title={`Reject ${cap1(a.requestedBy)}'s request?`}
        body={askReason ? `${cap1(a.requestedBy)} will be told it was rejected and why. Nothing is paid.` : `${cap1(a.requestedBy)} will be told it was rejected. Nothing is paid.`}
        confirmLabel="Reject request"
        tone="text"
        reason={askReason ? { label: "Reason (saved with the rejection)", required: true, placeholder: "e.g. Use the cached report from this morning", maxLength: 200 } : undefined}
        onCancel={() => setAsk(null)}
        onConfirm={(reason) => {
          setAsk(null);
          void onReject?.(a.id, askReason ? reason : undefined);
        }}
      />
    </article>
  );
}

export const ALERT_ACTION: Record<Alert["action"], { icon: string; label: string }> = {
  quarantine: { icon: "▲", label: "Quarantined" },
  trip: { icon: "❄︎", label: "Branch frozen" },
  none: { icon: "◌", label: "Watching" },
};

/** One watchtower alert (Console design, "Recent alerts" / "Lookout feed"). */
export function AlertRow({ alert: a, showDate = false, className }: { alert: Alert; showDate?: boolean; className?: string }) {
  const act = ALERT_ACTION[a.action];
  return (
    <div className={cx("qm-alert", className)} data-action={a.action}>
      <span className="qm-rrow-time" suppressHydrationWarning>
        {showDate ? dayClock(a.at) : <Time at={a.at} />}
      </span>
      <span className="qm-alert-text">
        <strong>{a.agentLabel}</strong> · {a.reason}
      </span>
      <span className="qm-alert-act">
        <span className="qm-alert-label">
          <span aria-hidden="true">{act.icon}</span> {act.label}
        </span>
        <TxLink tx={a.tx} explorerUrl={a.explorerUrl} />
      </span>
    </div>
  );
}
