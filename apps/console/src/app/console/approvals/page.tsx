"use client";
/** Approvals inbox: over-limit requests wait for the CFO, who signs a single-use delegation by approving. */
import { ErrorNote } from "@/components/bare";
import { useApprovals } from "@/hooks";
import { formatTusd, relativeTime, shortAddress } from "@/lib/format";

export default function ApprovalsPage() {
  const a = useApprovals();
  return (
    <>
      <h1>Approvals</h1>
      <ErrorNote error={a.error} />
      {a.loading && <p role="status">Loading…</p>}
      {!a.loading && a.approvals.length === 0 && <p>Nothing to approve.</p>}
      <ul>
        {a.approvals.map((x) => {
          const busy = a.busy[x.id];
          const res = a.results[x.id];
          return (
            <li key={x.id}>
              <p>
                <strong>{x.requestedBy}</strong> wants to pay <strong>{formatTusd(x.amount)}</strong> to {x.payeeLabel} <span className="mono">{shortAddress(x.payee)}</span> ({x.kind}).
                Status: {x.status}.{" "}
                <small>
                  {relativeTime(x.createdAt)}
                  {x.expiresAt && x.status === "pending" ? `, expires ${relativeTime(x.expiresAt)}` : ""}
                </small>
              </p>
              <p>{x.reason}</p>
              {x.status === "pending" && (
                <p>
                  <button type="button" disabled={Boolean(busy)} onClick={() => void a.approve(x.id)}>
                    {busy === "approving" ? "Approving…" : "Approve (signs a single-use delegation)"}
                  </button>{" "}
                  <button type="button" disabled={Boolean(busy)} onClick={() => void a.reject(x.id)}>
                    {busy === "rejecting" ? "Rejecting…" : "Reject"}
                  </button>
                </p>
              )}
              {res && <p data-tone={res.ok ? "good" : "bad"}>{res.text}</p>}
            </li>
          );
        })}
      </ul>
    </>
  );
}
