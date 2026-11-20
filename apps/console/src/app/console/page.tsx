"use client";
/** Console overview: treasury, tree summary, pending approvals, latest alerts, and the treasury kill switch. */
import Link from "next/link";
import { ErrorNote, TreeList } from "@/components/bare";
import { KillDialog } from "@/components/KillDialog";
import { useAlerts, useApprovals, useKill, useOrg, useTree } from "@/hooks";
import { formatTusd, relativeTime, shortAddress } from "@/lib/format";

export default function ConsoleHome() {
  const { org, error: orgError } = useOrg();
  const tree = useTree();
  const approvals = useApprovals();
  const alerts = useAlerts();
  const kill = useKill();
  return (
    <>
      <h1>Console</h1>
      <ErrorNote error={orgError} />
      {org && (
        <section aria-labelledby="org-h">
          <h2 id="org-h">Treasury</h2>
          <p>
            <span className="mono">{shortAddress(org.treasury)}</span> holds <strong>{formatTusd(org.treasuryBalance)}</strong> on {org.network}.
          </p>
          <button type="button" onClick={() => kill.freezeTreasury("CFO froze the treasury from the console")}>
            Freeze treasury
          </button>
        </section>
      )}
      <KillDialog kill={kill} />
      <section aria-labelledby="tree-h">
        <h2 id="tree-h">
          <Link href="/console/tree">Budget tree</Link>
        </h2>
        <ErrorNote error={tree.error} />
        <TreeList items={tree.roots} />
      </section>
      <section aria-labelledby="apr-h">
        <h2 id="apr-h">
          <Link href="/console/approvals">Approvals</Link> ({approvals.pending.length} waiting)
        </h2>
      </section>
      <section aria-labelledby="al-h">
        <h2 id="al-h">
          <Link href="/console/alerts">Alerts</Link>
        </h2>
        <ul>
          {alerts.alerts.slice(0, 3).map((a) => (
            <li key={a.id}>
              {a.agentLabel}: {a.reason} <small>{relativeTime(a.at)}</small>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
