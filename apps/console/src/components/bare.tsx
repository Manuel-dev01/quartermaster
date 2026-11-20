"use client";
/** Minimal, semantic building blocks for the bare pages. A design pass replaces these; the hooks stay. */
import type { ReactNode } from "react";
import type { FinalityStage, TreeNode } from "@quartermaster/api";
import type { TreeItem } from "@/hooks";
import type { LadderStep } from "@/lib/sandbox";
import { NODE_STATUS_TEXT, NODE_STATUS_TONE, STAGE_LABEL, STAGE_ORDER, STAGE_TEXT, STAGE_TONE, expiryText, formatTusd, periodText, shortAddress, spentRatio } from "@/lib/format";

export function ErrorNote({ error }: { error: string | null | undefined }) {
  return error ? <p role="alert" data-tone="bad">{error}</p> : null;
}

export function TxLink({ href, tx }: { href: string | null | undefined; tx: string | null | undefined }) {
  if (!tx) return null;
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="mono">
      {tx.slice(0, 10)}…
    </a>
  ) : (
    <span className="mono" title="No explorer for this chain">
      {tx.slice(0, 10)}…
    </span>
  );
}

export function StageChip({ stage }: { stage: FinalityStage }) {
  return (
    <span data-tone={STAGE_TONE[stage]} title={STAGE_TEXT[stage]}>
      {STAGE_LABEL[stage]}
    </span>
  );
}

/** signed → submitted → sequenced → virtual → verified, with the time each step was reached. */
export function Ladder({ steps, startedAt }: { steps: LadderStep[]; startedAt: number }) {
  const reached = new Map(steps.map((s) => [s.stage, s]));
  const failed = reached.get("failed");
  return (
    <ol aria-label="Payment status">
      {STAGE_ORDER.map((stage) => {
        const s = reached.get(stage);
        return (
          <li key={stage} aria-current={s && !STAGE_ORDER.slice(STAGE_ORDER.indexOf(stage) + 1).some((x) => reached.has(x)) ? "step" : undefined}>
            <strong data-tone={s ? STAGE_TONE[stage] : "muted"}>{STAGE_LABEL[stage]}</strong> {s ? `+${((s.at - startedAt) / 1000).toFixed(1)} s` : "…"}{" "}
            <small>{s?.note ?? STAGE_TEXT[stage]}</small>
          </li>
        );
      })}
      {failed && (
        <li>
          <strong data-tone="bad">Refused</strong> <span>{failed.note}</span>
        </li>
      )}
    </ol>
  );
}

export function Meter({ node }: { node: Pick<TreeNode, "cap" | "spent"> }) {
  const r = spentRatio(node);
  if (r === null) return null;
  return <meter min={0} max={1} value={r} low={0.5} high={0.85} optimum={0} aria-label={`${Math.round(r * 100)}% spent`} />;
}

export function NodeSummary({ n }: { n: TreeNode }) {
  return (
    <>
      <strong>
        {n.delegatorLabel} → {n.delegateLabel}
      </strong>{" "}
      <span data-tone={NODE_STATUS_TONE[n.status]}>{NODE_STATUS_TEXT[n.status]}</span>{" "}
      <span>
        {formatTusd(n.remaining, { nullText: "uncapped" })} left of {formatTusd(n.cap)}
      </span>{" "}
      <Meter node={n} /> {n.period && <small>{periodText(n.period)}</small>} <small>{expiryText(n.expiresAt)}</small>
    </>
  );
}

export function TreeList({ items, onSelect, selectedId }: { items: TreeItem[]; onSelect?: (id: string) => void; selectedId?: string | null }) {
  if (!items.length) return null;
  return (
    <ul role="tree">
      {items.map((n) => (
        <li key={n.id} role="treeitem" aria-selected={selectedId === n.id} aria-expanded={n.children.length ? true : undefined}>
          {onSelect ? (
            <button type="button" onClick={() => onSelect(n.id)}>
              <NodeSummary n={n} />
            </button>
          ) : (
            <NodeSummary n={n} />
          )}
          <TreeList items={n.children} onSelect={onSelect} selectedId={selectedId} />
        </li>
      ))}
    </ul>
  );
}

export function NodeDrawer({ node, onClose, actions }: { node: TreeNode; onClose: () => void; actions?: ReactNode }) {
  return (
    <aside aria-label="Delegation details">
      <h2>
        {node.delegatorLabel} → {node.delegateLabel}
      </h2>
      <p>
        <span data-tone={NODE_STATUS_TONE[node.status]}>{NODE_STATUS_TEXT[node.status]}</span>
        {node.statusReason ? `: ${node.statusReason}` : ""}
      </p>
      <dl>
        <dt>Kind</dt>
        <dd>{node.kind}</dd>
        <dt>Spent</dt>
        <dd>
          {formatTusd(node.spent, { nullText: "unknown" })} of {formatTusd(node.cap)}
        </dd>
        {node.period && (
          <>
            <dt>Rate limit</dt>
            <dd>{periodText(node.period)}</dd>
          </>
        )}
        <dt>Expiry</dt>
        <dd>{expiryText(node.expiresAt)}</dd>
        <dt>From</dt>
        <dd className="mono">{node.delegator}</dd>
        <dt>To</dt>
        <dd className="mono">{node.delegate}</dd>
        <dt>Delegation hash</dt>
        <dd className="mono">{node.id}</dd>
      </dl>
      <h3>What this delegation allows</h3>
      <ul>
        {node.caveats.map((c) => (
          <li key={c}>{c.replace(/0x[0-9a-fA-F]{40}/g, (a) => shortAddress(a))}</li>
        ))}
      </ul>
      {actions}
      <button type="button" onClick={onClose}>
        Close
      </button>
    </aside>
  );
}
