"use client";
/** Status pieces: node status chip, finality chip and ladder, verified badge. Each pairs a shape/icon with a word. */
import type { FinalityStage, TreeNode } from "@quartermaster/api";
import { NODE_STATUS_TEXT, STAGE_LABEL, STAGE_ORDER, STAGE_TEXT, formatDuration, stageIndex } from "@/lib/format";
import { clock } from "./util";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export type NodeStatus = TreeNode["status"];

/** Icon + word for every node status (Components design, "Status chips"). */
export const STATUS_CHIP: Record<NodeStatus, { icon: string; label: string }> = {
  active: { icon: "■", label: "Active" },
  frozen: { icon: "❄︎", label: "Frozen" },
  quarantined: { icon: "▲", label: "Quarantined" },
  revoked: { icon: "✕", label: "Revoked" },
  expired: { icon: "◌", label: "Expired" },
  spent: { icon: "●", label: "Used up" },
};

export function StatusChip({ status, className }: { status: NodeStatus; className?: string }) {
  const s = STATUS_CHIP[status];
  return (
    <span className={cx("qm-chip", className)} data-status={status} title={NODE_STATUS_TEXT[status]}>
      <span aria-hidden="true">{s.icon}</span> {s.label}
    </span>
  );
}

/** Typical time to reach each stage on Aevum, and what a side exit means. */
export const STAGE_ETA: Record<FinalityStage, string> = {
  signed: "instant",
  submitted: "~1 s",
  sequenced: "~15 s",
  virtual: "~30 min",
  verified: "~80 min, proven",
  failed: "no money moved",
  orphaned: "being re-checked",
};

/**
 * Five-cell finality ladder + label (Signed → Submitted → Sequenced → Batched to L1 → ZK-verified), or Failed / Dropped.
 * The label carries the meaning; the cells are decoration. `note` adds the typical time (true) or custom text.
 */
export function FinalityChip({ stage, note, className }: { stage: FinalityStage; note?: boolean | string; className?: string }) {
  const i = stageIndex(stage);
  const failed = stage === "failed";
  const cells = STAGE_ORDER.map((_, k) => (failed ? "bad" : k <= i ? (stage === "verified" ? "gold" : "on") : "off"));
  const chip = (
    <span className={cx("qm-fin", !note && className)} data-stage={stage} title={STAGE_TEXT[stage]}>
      <span className="qm-fin-cells" aria-hidden="true">
        {cells.map((c, k) => (
          <span key={k} data-c={c} />
        ))}
      </span>
      <span className="sr-only">Finality: </span>
      {STAGE_LABEL[stage]}
    </span>
  );
  if (!note) return chip;
  return (
    <span className={cx("qm-fin-wrap", className)}>
      {chip}
      <span className="qm-fin-note">{note === true ? STAGE_ETA[stage] : note}</span>
    </span>
  );
}

export interface FinalityStep {
  stage: FinalityStage;
  /** ms since epoch */
  at: number;
  note?: string;
}

/**
 * Vertical ladder for a receipt or a sandbox payment. Pass `steps` (PaymentRun.ladder) for times; with `startedAt`
 * the times read "+1.2 s", otherwise as clock times. Unreached stages show their typical time.
 */
export function FinalityLadder({ stage, steps = [], startedAt, failedReason, finalityNote, className }: { stage: FinalityStage; steps?: FinalityStep[]; startedAt?: number | null; failedReason?: string | null; finalityNote?: string | null; className?: string }) {
  const reached = new Map(steps.map((s) => [s.stage, s]));
  const failed = stage === "failed" || reached.has("failed");
  const cur = stageIndex(stage);
  const when = (s: FinalityStep | undefined) => (s ? (startedAt ? `+${formatDuration(s.at - startedAt)}` : clock(s.at, true)) : "");
  return (
    <ol className={cx("qm-ladder", className)} aria-label="Payment finality">
      {STAGE_ORDER.map((st, k) => {
        const s = reached.get(st);
        const done = !!s || (cur >= 0 && k <= cur);
        return (
          <li key={st} data-done={done || undefined} aria-current={k === cur ? "step" : undefined}>
            <span className="qm-ladder-label">
              <span aria-hidden="true">{done ? "✓" : "○"}</span> {STAGE_LABEL[st]}
              {s?.note && <span className="qm-ladder-note"> · {s.note}</span>}
            </span>
            <span className="qm-ladder-when" suppressHydrationWarning>
              {done ? when(s) : STAGE_ETA[st]}
            </span>
          </li>
        );
      })}
      {failed && (
        <li data-failed>
          <span className="qm-ladder-label">
            <span aria-hidden="true">✕</span> Failed{failedReason || reached.get("failed")?.note ? `: ${failedReason ?? reached.get("failed")?.note}` : ""}
          </span>
          <span className="qm-ladder-when">No money moved</span>
        </li>
      )}
      {finalityNote && <li className="qm-ladder-foot">{finalityNote}</li>}
    </ol>
  );
}

/**
 * ERC-8004 verification. Verified: filled with a check. Unverified: dashed and spelled out; `blocked` adds
 * "can't be paid" in the accent colour. `score` is the reputation (see reputationOf()).
 */
export function VerifiedBadge({ verified, score, reason, blocked, className }: { verified: boolean; score?: number | null; reason?: string | null; blocked?: boolean; className?: string }) {
  const parts = [verified ? "✓ Verified" : "Unverified"];
  if (score !== null && score !== undefined) parts.push(String(score));
  if (!verified && blocked) parts.push("can't be paid");
  return (
    <span className={cx("qm-badge", className)} data-verified={verified || undefined} data-blocked={(!verified && blocked) || undefined} title={reason ?? undefined}>
      {parts.join(" · ")}
      {score !== null && score !== undefined && <span className="sr-only"> reputation</span>}
    </span>
  );
}
