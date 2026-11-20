"use client";
/** Watchtower alerts: refusals, quarantines and frozen branches. */
import { ErrorNote, TxLink } from "@/components/bare";
import { useAlerts } from "@/hooks";
import { relativeTime } from "@/lib/format";

export default function AlertsPage() {
  const a = useAlerts();
  return (
    <>
      <h1>Alerts</h1>
      <ErrorNote error={a.error} />
      {!a.loading && a.alerts.length === 0 && <p>No alerts.</p>}
      <ul>
        {a.alerts.map((x) => (
          <li key={x.id} data-tone={x.action === "none" ? "warn" : "bad"}>
            <strong>{x.agentLabel}</strong>: {x.reason} <small>{relativeTime(x.at)}</small> {x.action !== "none" && <em>({x.action})</em>}{" "}
            <TxLink href={x.explorerUrl} tx={x.tx} />
          </li>
        ))}
      </ul>
    </>
  );
}
