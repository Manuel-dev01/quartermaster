"use client";
/** Console overview (Console Lookout, "Overview"): treasury and spending, recent alerts, approvals waiting, recent receipts. */
import Link from "next/link";
import {
  AlertRow,
  Amount,
  Banner,
  CONSOLE_EMPTY,
  CONSOLE_ERROR,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  PendingApprovalRow,
  ReceiptRow,
  Section,
  Stat,
  StatGrid,
  StaleNote,
  amount3,
  cap1,
  topFrozen,
} from "@/components/qm";
import { useAlerts, useApprovals, useOrg, useReceipts, useScreenPreview, useStats, useTree } from "@/hooks";
import { relativeTime } from "@/lib/format";

export default function ConsoleOverview() {
  const preview = useScreenPreview();
  const org = useOrg();
  const tree = useTree();
  const stats = useStats();
  const approvals = useApprovals();
  const alerts = useAlerts();
  const receipts = useReceipts({ pageSize: 5 });

  const nodes = tree.nodes;
  const budgets = nodes.filter((n) => n.kind === "root" || n.kind === "grant");
  const activeAgents = new Set(budgets.filter((n) => n.status === "active").map((n) => n.delegate.toLowerCase())).size;
  const stopped = nodes.filter((n) => n.status === "frozen" || n.status === "quarantined").length;
  const pending = approvals.pending;
  const oldest = stats.stats?.oldestPendingAt ?? pending.reduce<string | null>((m, a) => (m === null || a.createdAt < m ? a.createdAt : m), null);
  const top = stats.stats?.byAgent[0];
  const frozen = topFrozen(nodes);

  const loading = preview === "loading" || ((org.loading || tree.loading) && !org.data && !tree.data);
  const failed = preview === "error" || (!loading && !org.data && !tree.data && Boolean(org.error || tree.error));
  const empty = preview === "empty" || (!loading && !failed && tree.data !== undefined && budgets.length === 0 && receipts.items.length === 0);
  const stale = preview === "stale" || org.stale || tree.stale || stats.stale;

  return (
    <>
      <PageHeader kicker="CONSOLE" title="Overview" />
      {stale && !loading && !failed && <StaleNote stale updatedAt={tree.updatedAt ?? org.updatedAt ?? Date.now()} error={tree.error ?? org.error ?? stats.error} />}
      {frozen && !loading && !failed && (
        <Banner icon="❄︎" title={`${frozen.delegateLabel} branch is frozen.${frozen.statusReason ? ` ${frozen.statusReason}` : ""}`}>
          Payments under it are refused until a guardian unfreezes it. <Link href={`/console/tree?node=${frozen.id}`}>Open in the tree</Link>
        </Banner>
      )}
      {loading ? (
        <LoadingState stats={4} rows={3} />
      ) : failed ? (
        <ErrorState title={CONSOLE_ERROR.overview} onRetry={() => void Promise.all([org.refresh(), tree.refresh(), stats.refresh()])} extra={org.error || tree.error ? <span className="qm-muted-sm">{org.error ?? tree.error}</span> : undefined} />
      ) : empty ? (
        <EmptyState
          title={CONSOLE_EMPTY.overview.title}
          body={CONSOLE_EMPTY.overview.body}
          action={
            <Link className="btn btn-primary" href={CONSOLE_EMPTY.overview.href}>
              {CONSOLE_EMPTY.overview.cta}
            </Link>
          }
        />
      ) : (
        <>
          <StatGrid>
            <Stat label="Treasury balance" value={org.org ? <Amount value={org.org.treasuryBalance} /> : "–"} note="tUSD8 · held by the treasury" />
            <Stat
              label="Spent today"
              value={stats.stats ? <Amount value={stats.stats.today.spent} /> : "–"}
              note={stats.stats ? `${stats.stats.today.payments} payment${stats.stats.today.payments === 1 ? "" : "s"}` : stats.error ? "Couldn't load spending" : "Counting…"}
            />
            <Stat
              label="Spent this week"
              value={stats.stats ? <Amount value={stats.stats.week.spent} /> : "–"}
              note={
                stats.stats
                  ? top
                    ? `last 7 days · most by ${cap1(top.agent)} (${amount3(top.spentWeek)})`
                    : "last 7 days · no payments"
                  : stats.error
                    ? "Couldn't load spending"
                    : "Counting…"
              }
            />
            {tree.data ? (
              <Stat label="Active agents" value={String(activeAgents)} note={stopped ? `${stopped} quarantined or frozen` : "None stopped"} noteTone={stopped ? "accent" : "muted"} />
            ) : (
              <Stat label="Active agents" value="–" note={tree.error ? "Couldn't load the budgets" : "Counting…"} noteTone={tree.error ? "accent" : "muted"} />
            )}
            <Stat
              label="Pending approvals"
              value={String(pending.length)}
              note={pending.length && oldest ? <span suppressHydrationWarning>Oldest waiting since {relativeTime(oldest)}</span> : "Nothing waiting"}
              noteTone={pending.length ? "amber" : "muted"}
            />
          </StatGrid>

          <div className="qm-two">
            <Section title="Recent alerts" level={2} id="ov-alerts" action={<Link href="/console/alerts">All alerts</Link>}>
              {alerts.alerts.length ? (
                alerts.alerts.slice(0, 3).map((a) => <AlertRow key={a.id} alert={a} />)
              ) : (
                <p className="qm-empty-line">{alerts.loading ? "Reading the lookout feed…" : alerts.error ? `Couldn't load alerts: ${alerts.error}` : "All quiet. No refused payments or stops."}</p>
              )}
            </Section>
            <Section title="Waiting for you" level={2} id="ov-pending" action={<Link href="/console/approvals">Approvals inbox</Link>}>
              {pending.length ? pending.slice(0, 4).map((a) => <PendingApprovalRow key={a.id} approval={a} />) : <p className="qm-empty-line">{approvals.loading ? "Checking…" : "Nothing waiting."}</p>}
            </Section>
          </div>

          <Section title="Recent receipts" level={2} id="ov-receipts" action={<Link href="/console/receipts">Full ledger</Link>}>
            {receipts.items.length ? (
              receipts.items.slice(0, 5).map((r) => <ReceiptRow key={r.id} receipt={r} showPurpose={false} />)
            ) : (
              <p className="qm-empty-line">{receipts.loading ? "Reading the ledger…" : receipts.error ? `Couldn't load receipts: ${receipts.error}` : "No payments yet."}</p>
            )}
          </Section>
        </>
      )}
    </>
  );
}
