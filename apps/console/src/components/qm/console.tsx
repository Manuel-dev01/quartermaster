"use client";
/**
 * Console screen pieces (Console Lookout design): the budget tree in tiers, the budget and receipt drawers with
 * lineage, kill-switch cards, the undo-a-stop button and the screens' empty / error copy. Props only; the pages in
 * app/console bind them to @/hooks.
 */
import "./console.css";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Approval, Lineage, Receipt, TreeNode, TxResult } from "@quartermaster/api";
import { STAGE_LABEL, expiryText, shortAddress, shortHash, stageIndex } from "@/lib/format";
import { NODE_KIND_LABEL, TreeNodeCard } from "./cards";
import { ConfirmDialog } from "./dialog";
import { Amount, CopyButton, InlineError, Kicker, TxLink } from "./primitives";
import { FinalityLadder, StatusChip } from "./status";
import { amount3, cap1, clock, dayClock, payeeName, toMs } from "./util";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export type ConsoleScreen = "overview" | "tree" | "approvals" | "receipts" | "alerts";

/** The design's EMPTY copy per screen (CTA hrefs mapped to console routes). */
export const CONSOLE_EMPTY: Record<ConsoleScreen, { title: string; body: string; cta: string; href: string }> = {
  overview: { title: "No agents yet.", body: "Your treasury is set up, but nothing can spend until you grant a first budget.", cta: "Grant a first budget", href: "/console/policy" },
  tree: { title: "Your tree is just the treasury.", body: "Give an agent a budget and it appears here as the first branch.", cta: "Grant a first budget", href: "/console/policy" },
  approvals: { title: "Nothing waiting.", body: "Requests over an agent's limits land here for you to approve once or reject.", cta: "See your budgets", href: "/console/tree" },
  receipts: { title: "No payments yet.", body: "Every payment your agents make is listed here with its proof and the signatures above it.", cta: "Try a payment in the sandbox", href: "/try" },
  alerts: { title: "All quiet.", body: "The lookout posts here when it sees refused payments or unusual spending. Kill switches stay available.", cta: "Run the red-team lab", href: "/console/redteam" },
};

/** The design's ERR headings per screen. */
export const CONSOLE_ERROR: Record<ConsoleScreen, string> = {
  overview: "We couldn't load your treasury.",
  tree: "We couldn't load the budget tree.",
  approvals: "We couldn't load approvals.",
  receipts: "We couldn't load the ledger.",
  alerts: "We couldn't load the lookout feed.",
};

/** One pending approval as a link row ("Waiting for you" on the overview). */
export function PendingApprovalRow({ approval: a, href = "/console/approvals" }: { approval: Approval; href?: string }) {
  return (
    <a className="qm-pending-row" href={href}>
      <span>
        <strong>{cap1(a.requestedBy)}</strong> <span aria-hidden="true">→</span>
        <span className="sr-only">asks to pay</span> {payeeName(a.payeeLabel)}
      </span>
      <span className="qm-pending-row-amt">
        <Amount value={a.amount} />
      </span>
      <span className="qm-pending-row-why">{a.reason}</span>
    </a>
  );
}

/** The highest frozen node whose parent isn't frozen (the design's "Growth branch is frozen" banner), or null. */
export function topFrozen(nodes: readonly TreeNode[]): TreeNode | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return nodes.find((n) => n.status === "frozen" && (!n.parentId || byId.get(n.parentId)?.status !== "frozen")) ?? null;
}

/** Nodes grouped by depth (roots first), in the order given. */
export function tiersOf(nodes: readonly TreeNode[]): TreeNode[][] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const d = (n: TreeNode, guard = 0): number => {
    const known = depth.get(n.id);
    if (known !== undefined) return known;
    const p = n.parentId ? byId.get(n.parentId) : undefined;
    const v = p && guard < 32 ? d(p, guard + 1) + 1 : 0;
    depth.set(n.id, v);
    return v;
  };
  const tiers: TreeNode[][] = [];
  for (const n of nodes) (tiers[d(n)] ??= []).push(n);
  return tiers.filter(Boolean);
}

/** The live tree as rows of cards, one row per depth (Console design, "Budget tree"). */
export function TreeTiers({ nodes, selectedId, onSelect }: { nodes: readonly TreeNode[]; selectedId?: string | null; onSelect?: (id: string) => void }) {
  const tiers = tiersOf(nodes);
  return (
    <div className="qm-tiers">
      {tiers.map((tier, i) => (
        <div className="qm-tier" key={i}>
          {i > 0 && <div className="qm-tier-stem" aria-hidden="true" />}
          <ul className="qm-tier-row" aria-label={i === 0 ? "Top-level budgets" : `Budgets ${i} level${i === 1 ? "" : "s"} down`}>
            {tier.map((n) => (
              <li key={n.id} data-id={n.id}>
                <TreeNodeCard node={n} selected={n.id === selectedId} onSelect={onSelect} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** Drawer frame: heading (focused when `focusKey` changes), close button, Esc to close. */
export function Drawer({ label, kicker, title, sub, onClose, focusKey, children, className }: { label: string; kicker?: ReactNode; title: ReactNode; sub?: ReactNode; onClose: () => void; focusKey?: string | null; children?: ReactNode; className?: string }) {
  const h = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  useEffect(() => {
    if (focusKey) h.current?.focus({ preventScroll: false });
  }, [focusKey]);
  return (
    <aside
      className={cx("qm-drawer", className)}
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !(e.target as HTMLElement).closest("dialog")) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="qm-drawer-head">
        <div className="qm-drawer-head-text">
          {kicker}
          <h2 id={titleId} ref={h} tabIndex={-1}>
            {title}
          </h2>
          {sub && <span className="qm-drawer-sub">{sub}</span>}
        </div>
        <button type="button" className="btn btn-secondary btn-icon qm-drawer-close" onClick={onClose} aria-label={`Close ${label.toLowerCase()}`}>
          <span aria-hidden="true">✕</span>
        </button>
      </div>
      {children}
    </aside>
  );
}

/** A titled block inside a drawer (RULES, LINE OF AUTHORITY…). */
export function DrawerSection({ title, children, className }: { title: string; children?: ReactNode; className?: string }) {
  return (
    <div className={cx("qm-drawer-sec", className)}>
      <Kicker tone="amber">{title}</Kicker>
      {children}
    </div>
  );
}

/**
 * The budget drawer (Console design, "Budget details"): figures, rules, line of authority, recent payments, then the
 * actions the page passes (freeze, undo, revoke note, narrower budget).
 */
export function BudgetDrawer({
  node,
  parent,
  kids,
  payments,
  explorerNote,
  onSelect,
  onClose,
  focusKey,
  actions,
}: {
  node: TreeNode;
  parent?: TreeNode | null;
  kids: readonly TreeNode[];
  /** Receipts whose authority chain runs through this node, newest first. */
  payments: readonly Receipt[];
  explorerNote?: ReactNode;
  onSelect: (id: string) => void;
  onClose: () => void;
  focusKey?: string | null;
  actions?: ReactNode;
}) {
  const sub = node.statusReason ?? (node.status === "active" ? (node.expiresAt ? expiryText(node.expiresAt) : "No expiry") : null);
  return (
    <Drawer label="Budget details" kicker={<span style={{ alignSelf: "flex-start" }}><StatusChip status={node.status} /></span>} title={node.delegateLabel} sub={sub ? <span suppressHydrationWarning>{sub}</span> : undefined} onClose={onClose} focusKey={focusKey}>
      <div className="qm-drawer-figs">
        <div>
          <span>Spent</span>
          <strong>{node.spent === null ? "–" : <Amount value={node.spent} />}</strong>
        </div>
        <div>
          <span>Left</span>
          <strong>{node.remaining === null ? "–" : <Amount value={node.remaining} />}</strong>
        </div>
        <div>
          <span>Cap</span>
          <strong>
            <Amount value={node.cap} nullText="No cap" />
          </strong>
        </div>
      </div>
      <DrawerSection title="Rules">
        {node.caveats.length ? (
          <ul className="qm-drawer-list">
            {node.caveats.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        ) : (
          <span className="qm-dim">No rules recorded for this link.</span>
        )}
      </DrawerSection>
      <DrawerSection title="Line of authority">
        <span className="qm-drawer-links">
          Parent:{" "}
          {parent ? (
            <button type="button" className="btn btn-ghost" onClick={() => onSelect(parent.id)}>
              {parent.delegateLabel}
            </button>
          ) : (
            <span>none, granted by {node.delegatorLabel}</span>
          )}
        </span>
        <span className="qm-drawer-links">
          Children:{" "}
          {kids.length ? (
            kids.map((k) => (
              <button key={k.id} type="button" className="btn btn-ghost" onClick={() => onSelect(k.id)}>
                {k.delegateLabel}
              </button>
            ))
          ) : (
            <span>none</span>
          )}
        </span>
        <span className="qm-muted-sm">
          {NODE_KIND_LABEL[node.kind].toLowerCase()} · {node.delegatorLabel} <span aria-hidden="true">→</span>
          <span className="sr-only">to</span> {node.delegateLabel} · <span className="mono" title={node.id}>{shortHash(node.id)}</span>
        </span>
      </DrawerSection>
      <DrawerSection title="Recent payments">
        {payments.length ? (
          <div>
            {payments.slice(0, 4).map((r) => (
              <div className="qm-drawer-pay" key={r.id}>
                <span>{payeeName(r.payeeLabel)}</span>
                <span className="qm-num">
                  <Amount value={r.amount} /> · {STAGE_LABEL[r.stage]}
                </span>
                <TxLink tx={r.tx} explorerUrl={r.explorerUrl} none={<span className="qm-dim">no tx yet</span>} />
              </div>
            ))}
            {explorerNote}
          </div>
        ) : (
          <span className="qm-muted-sm">No payments under this budget yet.</span>
        )}
      </DrawerSection>
      {actions && <div className="qm-drawer-actions">{actions}</div>}
    </Drawer>
  );
}

const HOP_KIND: Record<NonNullable<Lineage["hops"][number]["kind"]>, string> = { leaf: "Payment", grant: "Budget", approval: "One-time approval", root: "Root grant from the treasury" };

/** Leaf-first authority chain with labels and signatures (receipt drawer). Falls back to hashes while loading. */
export function LineageList({ chain, lineage, settled }: { chain: readonly string[]; lineage?: Lineage | null; settled: boolean }) {
  if (!chain.length) return <span className="qm-muted-sm">Paid directly by the treasury (EIP-3009), with no delegation chain above it.</span>;
  const hops = lineage?.hops ?? chain.map((hash) => ({ hash, kind: null, known: false, delegator: null, delegatorLabel: null, delegate: null, delegateLabel: null, signature: null, caveats: [] as string[] }));
  return (
    <ol className="qm-lineage" aria-label="Authority chain, payment first, treasury last">
      {hops.map((h, i) => {
        const who = h.delegatorLabel && h.delegateLabel ? (
          <>
            {h.delegatorLabel} <span aria-hidden="true">→</span>
            <span className="sr-only">granted to</span> {h.delegateLabel}
          </>
        ) : (
          <>
            Delegation <span className="mono">{shortHash(h.hash)}</span>
          </>
        );
        return (
          <li key={`${h.hash}-${i}`}>
            <span className="qm-lineage-rail" aria-hidden="true">
              <span className="qm-lineage-dot" />
              <span className="qm-lineage-line" />
            </span>
            <span className="qm-lineage-body">
              <span className="qm-lineage-kind">{h.kind ? HOP_KIND[h.kind] : i === 0 ? "Payment" : "Delegation"}</span>
              <span>{who}</span>
              {h.caveats.length > 0 && <span className="qm-lineage-cav">{h.caveats.slice(0, 2).join(" ")}</span>}
              <span className="qm-lineage-sig" title={h.signature ?? h.hash}>
                {h.signature ? (
                  <>
                    sig {shortAddress(h.signature, 6, 4)} {settled ? <>· <span aria-hidden="true">✓</span> checked on chain</> : "· not settled yet"}
                  </>
                ) : h.known ? (
                  `hash ${shortHash(h.hash)}`
                ) : (
                  `hash ${shortHash(h.hash)} · not in this gateway's registry`
                )}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** Receipt drawer (Console design, "Receipt detail"): lineage, finality, the signed receipt and the explorer link. */
export function ReceiptDrawer({ receipt: r, lineage, lineageError, onRetryLineage, onClose, focusKey }: { receipt: Receipt; lineage?: Lineage | null; lineageError?: string | null; onRetryLineage?: () => void; onClose: () => void; focusKey?: string | null }) {
  const pending = r.stage === "signed" || r.stage === "submitted";
  const settled = stageIndex(r.stage) >= 2;
  const at = toMs(r.createdAt);
  const purpose = r.purposeText ?? (r.purpose ? `Purpose tag ${shortHash(r.purpose)}` : "No purpose tag");
  const steps = settled && at ? [{ stage: "sequenced" as const, at, note: r.block ? `block ${r.block}` : undefined }] : [];
  const signed = JSON.stringify(
    { id: r.id, tx: r.tx, block: r.block, stage: r.stage, payer: r.payer, payee: r.payee, payeeLabel: r.payeeLabel, amount: r.amount, amountDisplay: `${amount3(r.amount)} tUSD8`, purpose: r.purpose, agent: r.agent, createdAt: r.createdAt, authorityChain: r.authorityChain, signature: r.signature },
    null,
    2,
  );
  return (
    <Drawer
      label="Receipt detail"
      kicker={
        <Kicker>
          RECEIPT · <span suppressHydrationWarning>{dayClock(r.createdAt)}</span>
        </Kicker>
      }
      title={
        <>
          {amount3(r.amount)} <span className="sr-only">tUSD8</span> to {payeeName(r.payeeLabel)}
        </>
      }
      sub={
        <>
          {purpose} · {r.stageText}
        </>
      }
      onClose={onClose}
      focusKey={focusKey}
    >
      {pending && (
        <div className="qm-drawer-pending" role="status">
          Still settling. Don&apos;t pay again.
        </div>
      )}
      <DrawerSection title={`Lineage · ${cap1(r.agent)} back to the treasury`}>
        <LineageList chain={r.authorityChain} lineage={lineage} settled={settled} />
        {lineageError && (
          <div className="qm-row-gap">
            <InlineError>Couldn&apos;t load the names and signatures: {lineageError}</InlineError>
            {onRetryLineage && (
              <button type="button" className="btn btn-ghost" onClick={onRetryLineage}>
                Try again
              </button>
            )}
          </div>
        )}
      </DrawerSection>
      <DrawerSection title="Finality">
        <FinalityLadder stage={r.stage} steps={steps} failedReason={r.stage === "failed" ? r.stageText : null} />
      </DrawerSection>
      <DrawerSection title="Signed receipt">
        <div className="qm-drawer-row">
          <span className="qm-muted-sm">{r.signature ? "EIP-712, signed by the receipts service" : "Not signed yet (read from the indexer)"}</span>
          <CopyButton text={signed} what="receipt JSON" />
        </div>
        <pre className="qm-drawer-json" tabIndex={0} aria-label="Receipt JSON">
          {signed}
        </pre>
        <TxLink tx={r.tx} explorerUrl={r.explorerUrl} label="View on explorer" copy none={<span className="qm-dim">No transaction yet.</span>} />
      </DrawerSection>
    </Drawer>
  );
}

/** One kill-switch card on the alerts screen (Console design, "Kill switch"). */
export function KillCard({ scope, title, body, children }: { scope: "branch" | "agent" | "treasury"; title: string; body: string; children?: ReactNode }) {
  const id = useId();
  return (
    <article className="qm-killcard" data-scope={scope} aria-labelledby={id}>
      <div className="qm-killcard-top">
        <Kicker>KILL SWITCH</Kicker>
        <span className="qm-muted-sm">One transaction</span>
      </div>
      <h2 id={id}>{title}</h2>
      <p>{body}</p>
      <div className="qm-killcard-foot">{children}</div>
    </article>
  );
}

/**
 * Undo one guardian stop (demo resets): asks first, then shows sending → done (time + tx) | error. Wire to
 * useReset(): `status`/`result`/`error` only for the request this button sent (sameReset).
 */
export function UndoStopButton({
  label,
  title,
  body,
  onConfirm,
  status = "idle",
  result,
  error,
  disabled,
}: {
  label: string;
  title: string;
  body: string;
  onConfirm: () => void | Promise<unknown>;
  status?: "idle" | "sending" | "done" | "error";
  result?: TxResult | null;
  error?: string | null;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [doneAt, setDoneAt] = useState<number | null>(null);
  useEffect(() => {
    if (status === "done" && doneAt === null) setDoneAt(Date.now());
    if (status !== "done" && doneAt !== null) setDoneAt(null);
  }, [status, doneAt]);
  return (
    <div className="qm-undo">
      {status === "done" ? (
        <div className="qm-undo-done" role="status">
          <strong>
            <span aria-hidden="true">↺ </span>Undone at <span suppressHydrationWarning>{clock(doneAt ?? Date.now())}</span>
          </strong>
          <TxLink tx={result?.tx} explorerUrl={result?.explorerUrl} />
          {result?.status === "submitted" && <span className="qm-muted-sm">Submitted; waiting for the block.</span>}
        </div>
      ) : (
        <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)} disabled={disabled || status === "sending"} aria-busy={status === "sending" || undefined}>
          {status === "sending" ? (
            "Sending…"
          ) : (
            <>
              <span aria-hidden="true">↺ </span>
              {label}
            </>
          )}
        </button>
      )}
      {status === "error" && error && <InlineError>{error}</InlineError>}
      <ConfirmDialog
        open={open}
        title={title}
        body={body}
        confirmLabel={label}
        tone="amber"
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          setOpen(false);
          void onConfirm();
        }}
      />
    </div>
  );
}

/** Typed-confirmation match: case, spacing and the "…" of shortened addresses don't matter ("..." works too). */
export function confirmMatches(typed: string, label: string): boolean {
  const norm = (s: string) => s.normalize("NFKC").replace(/…/g, "...").replace(/\s+/g, " ").trim().toLowerCase();
  return norm(typed).length > 0 && norm(typed) === norm(label);
}

/**
 * Revoke a budget for good (TreeNode.revokeBy). Revoking can't be undone, so the confirm step asks the user to type the
 * delegate's label. Without `revokeBy` it stays disabled with a plain reason; without the admin token it says where
 * to set it. After a revoke it shows the transaction (from the hook, or TreeNode.revokedTx after a reload).
 */
export function RevokeButton({
  node,
  hasToken,
  tokenHint,
  note,
  onConfirm,
  status = "idle",
  result,
  error,
}: {
  node: TreeNode;
  hasToken: boolean;
  /** Where to set the admin token (a link). */
  tokenHint?: ReactNode;
  /** Extra warning in the dialog (e.g. this is the judge sandbox's root). */
  note?: ReactNode;
  onConfirm: () => void | Promise<unknown>;
  status?: "idle" | "sending" | "done" | "error";
  result?: TxResult | null;
  error?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const fieldId = useId();
  const noteId = useId();
  const label = node.delegateLabel;
  const ok = confirmMatches(typed, label);
  const tx = result?.tx ?? node.revokedTx ?? null;
  const explorerUrl = result?.explorerUrl ?? null;

  if (status === "done" || (node.status === "revoked" && tx)) {
    return (
      <div className="qm-undo-done" role="status">
        <strong>
          <span aria-hidden="true">✕ </span>Revoked for good
        </strong>
        <TxLink tx={tx} explorerUrl={explorerUrl} />
        {result?.status === "submitted" && <span className="qm-muted-sm">Submitted; waiting for the block. Don&apos;t send it again.</span>}
      </div>
    );
  }
  if (node.status === "revoked") return <span className="qm-muted-sm">Already revoked: nothing under it can spend again.</span>;
  const why = !node.revokeBy
    ? `Revoking is permanent and must be sent by whoever granted it (${node.delegatorLabel}); this gateway doesn't hold that key. Freezing stops it now and can be undone.`
    : !hasToken
      ? null
      : node.revokeBy === "treasury"
        ? "Permanent. One treasury transaction, signed by the CFO. Freezing is the reversible stop."
        : "Permanent. The sandbox issuer sends one transaction to revoke this session.";
  const disabled = !node.revokeBy || !hasToken || status === "sending";
  return (
    <div className="qm-undo">
      <button type="button" className="btn btn-danger-outline" disabled={disabled} aria-describedby={noteId} aria-busy={status === "sending" || undefined} onClick={() => (setTyped(""), setOpen(true))}>
        {status === "sending" ? (
          "Revoking…"
        ) : (
          <>
            <span aria-hidden="true">✕ </span>Revoke
          </>
        )}
      </button>
      <span id={noteId} className="qm-muted-sm">
        {why ?? <>Revoking needs the demo org&apos;s admin token. {tokenHint}</>}
      </span>
      {status === "error" && error && <InlineError>{error}</InlineError>}
      <ConfirmDialog
        open={open}
        tone="accent"
        title={`Revoke ${label} for good?`}
        body={`${label} and every budget below it stop forever. Unlike a freeze, this can't be undone: you'd have to grant a new budget. Settled payments stay settled.`}
        confirmLabel="Revoke for good"
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          if (!ok) return;
          setOpen(false);
          void onConfirm();
        }}
        confirmDisabled={!ok}
      >
        {note && <p className="qm-dialog-body">{note}</p>}
        <div className="field">
          <label className="field-label" htmlFor={fieldId}>
            Type <strong className="mono">{label}</strong> to confirm
          </label>
          <input id={fieldId} className="input" value={typed} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} aria-invalid={typed.length > 0 && !ok ? true : undefined} style={{ background: "var(--color-bg)" }} />
          <span className="field-hint" aria-live="polite">
            {typed.length === 0 ? "The Revoke button unlocks when the name matches." : ok ? "✓ Matches." : "✕ Doesn't match yet."}
          </span>
        </div>
      </ConfirmDialog>
    </div>
  );
}
