"use client";
/**
 * Budget tree (Console Lookout, "Budget tree"): the live tree in tiers (polled every 3 s), the budget drawer with its
 * rules, line of authority and payments, the branch kill switch, and the undo for whatever stop blocks the budget.
 */
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import type { KillRequest, Receipt, ResetRequest, TreeNode } from "@quartermaster/api";
import {
  Banner,
  BudgetDrawer,
  CONSOLE_EMPTY,
  CONSOLE_ERROR,
  EmptyState,
  ErrorState,
  KillSwitchButton,
  LoadingState,
  PageHeader,
  RevokeButton,
  StaleNote,
  TreeTiers,
  UndoStopButton,
  topFrozen,
} from "@/components/qm";
import { sameReset, useAdminToken, useKill, useOrg, useReceipts, useReset, useRevoke, useScreenPreview, useTree } from "@/hooks";
import { gateway } from "@/lib/api";

/** The undo that matches what blocks `n` (from the gateway's breaker info), or null. */
function undoFor(n: TreeNode, byId: Map<string, TreeNode>): { req: ResetRequest; label: string; title: string; body: string } | { goTo: TreeNode } | null {
  const b = n.breaker;
  if (!b) return null;
  if (b.code === 1) return { req: { action: "resetRealm" }, label: "Unfreeze the treasury", title: "Unfreeze the whole treasury?", body: "Every budget that isn't stopped some other way can pay again. One treasury transaction, signed by the CFO." };
  if (b.code === 2) {
    if (b.link.toLowerCase() !== n.id.toLowerCase()) {
      const up = byId.get(b.link);
      return up ? { goTo: up } : null;
    }
    return { req: { action: "resetDelegation", delegationHash: n.id as `0x${string}` }, label: "Unfreeze this branch", title: `Unfreeze ${n.delegateLabel}?`, body: `${n.delegateLabel} and the budgets below it can pay again, within their rules. One treasury transaction, signed by the CFO.` };
  }
  if (b.agent) {
    const who = b.code === 4 ? n.delegateLabel : n.delegatorLabel;
    return { req: { action: "releaseAgent", agent: b.agent as `0x${string}` }, label: `Release ${who}`, title: `Release ${who}?`, body: `${who} can pay again in every chain it's in, within each budget's rules. One treasury transaction, signed by the CFO.` };
  }
  return null;
}

export default function TreePage() {
  const preview = useScreenPreview();
  const t = useTree();
  const receipts = useReceipts({ pageSize: 50 });
  const kill = useKill();
  const reset = useReset();
  const revoke = useRevoke();
  const { token } = useAdminToken();
  const { org } = useOrg();
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [auto, setAuto] = useState(false);

  // ?node=<hash> preselects (links from the overview banner); otherwise the first top-level budget, without focus
  useEffect(() => {
    if (auto || !t.nodes.length) return;
    setAuto(true);
    let want: string | null = null;
    try {
      want = new URLSearchParams(window.location.search).get("node");
    } catch {
      want = null;
    }
    const pick = (want && t.byId.get(want)) || t.roots[0];
    if (pick) t.select(pick.id);
    if (want && t.byId.get(want)) setFocusKey(`${want}:auto`);
  }, [auto, t]);

  const select = (id: string) => {
    t.select(id);
    setFocusKey(`${id}:${Date.now()}`);
  };
  const n = t.selected;
  const kids = useMemo(() => (n ? t.nodes.filter((c) => c.parentId === n.id) : []), [n, t.nodes]);
  // This budget's own payments, filtered by the gateway (the newest-50 page alone misses budgets that paid earlier);
  // until that answers, or if it can't, fall back to what the latest page holds.
  const [own, setOwn] = useState<{ id: string; items: Receipt[] } | null>(null);
  const nid = n?.id;
  useEffect(() => {
    if (!nid) return;
    let live = true;
    const load = () =>
      gateway()
        .receipts({ delegation: nid, limit: 4 })
        .then((p) => live && setOwn({ id: nid, items: p.items }))
        .catch(() => {});
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [nid]);
  const payments = useMemo(
    () => (n ? (own?.id === n.id ? own.items : receipts.items.filter((r) => r.authorityChain.some((h) => h.toLowerCase() === n.id.toLowerCase()))) : []),
    [n, own, receipts.items],
  );
  const frozen = topFrozen(t.nodes);

  const loading = preview === "loading" || (t.loading && !t.data);
  const failed = preview === "error" || (!loading && !t.data && Boolean(t.error));
  const empty = preview === "empty" || (!loading && !failed && t.data !== undefined && t.nodes.length === 0);

  const killState = (k: KillRequest) => (kill.pending?.action === k.action && (k.action !== "tripDelegation" || (kill.pending.action === "tripDelegation" && kill.pending.delegationHash === k.delegationHash)) ? { status: kill.status, result: kill.result, error: kill.error } : {});

  const actions = (node: TreeNode) => {
    const u = undoFor(node, t.byId);
    const freeze: KillRequest = { action: "tripDelegation", delegationHash: node.id as `0x${string}`, reason: "" };
    const alive = node.status === "active";
    // a budget from a visitor's own treasury (setup wizard): the demo org's guardian and CFO have no say over it
    if (node.treasury && org && node.treasury.toLowerCase() !== org.treasury.toLowerCase())
      return (
        <p className="qm-muted-sm">
          This budget belongs to a visitor&apos;s own treasury ({node.delegatorLabel}). Its owner&apos;s wallet is its guardian and the only key that can freeze or revoke it; the demo org&apos;s switches don&apos;t apply.
        </p>
      );
    return (
      <>
        {alive && <KillSwitchButton scope="branch" target={node.delegateLabel} onConfirm={(reason) => kill.send({ ...freeze, reason }, { node: node.delegateLabel })} {...killState(freeze)} />}
        {u && "req" in u && (
          <UndoStopButton
            label={u.label}
            title={u.title}
            body={u.body}
            onConfirm={() => reset.send(u.req)}
            {...(sameReset(reset.pending, u.req) ? { status: reset.status, result: reset.result, error: reset.error } : {})}
          />
        )}
        {u && "goTo" in u && (
          <p className="qm-muted-sm">
            Frozen because {u.goTo.delegateLabel} is frozen.{" "}
            <button type="button" className="btn btn-ghost" onClick={() => select(u.goTo.id)}>
              Go to {u.goTo.delegateLabel}
            </button>
          </p>
        )}
        <RevokeButton
          node={node}
          hasToken={Boolean(token)}
          tokenHint={<Link href="/console/redteam">Set it on the Red-team lab page.</Link>}
          note={/sandbox issuer/i.test(node.delegateLabel) && node.kind === "root" ? "This is the judge sandbox's root grant: revoking it ends every sandbox session for good, and the sandbox needs a new bootstrap." : undefined}
          onConfirm={() => revoke.send(node.id)}
          {...(revoke.pending === node.id.toLowerCase() ? { status: revoke.status, result: revoke.result, error: revoke.error } : {})}
        />
        <Link className="btn btn-primary" href={`/console/policy?parent=${node.id}`}>
          Give a narrower budget <span aria-hidden="true">→</span>
        </Link>
      </>
    );
  };

  return (
    <>
      <PageHeader kicker="CONSOLE" title="Budget tree" description="Every budget is a grant from the one above it. Bars show what's left. Select a budget to see its rules and act on it." />
      {(preview === "stale" || t.stale) && !loading && !failed && <StaleNote stale updatedAt={t.updatedAt ?? Date.now()} error={t.error} />}
      {frozen && !loading && !failed && !empty && (
        <Banner icon="❄︎" title={`${frozen.delegateLabel} branch is frozen.`}>
          Payments under it are refused until a guardian unfreezes it.
        </Banner>
      )}
      {loading ? (
        <LoadingState rows={4} label="Reading the tree from the chain…" />
      ) : failed ? (
        <ErrorState title={CONSOLE_ERROR.tree} onRetry={() => void t.refresh()} extra={t.error ? <span className="qm-muted-sm">{t.error}</span> : undefined} />
      ) : empty ? (
        <EmptyState
          title={CONSOLE_EMPTY.tree.title}
          body={CONSOLE_EMPTY.tree.body}
          action={
            <Link className="btn btn-primary" href={CONSOLE_EMPTY.tree.href}>
              {CONSOLE_EMPTY.tree.cta}
            </Link>
          }
        />
      ) : (
        <div className="qm-split">
          <div className="qm-split-main">
            <TreeTiers nodes={t.nodes} selectedId={n?.id} onSelect={select} />
          </div>
          {n && (
            <BudgetDrawer
              node={n}
              parent={n.parentId ? t.byId.get(n.parentId) : null}
              kids={kids}
              payments={payments}
              onSelect={select}
              onClose={() => {
                const id = n.id;
                t.select(null);
                setFocusKey(null);
                requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`li[data-id="${id}"] button.qm-node`)?.focus());
              }}
              focusKey={focusKey}
              actions={actions(n)}
            />
          )}
        </div>
      )}
    </>
  );
}
