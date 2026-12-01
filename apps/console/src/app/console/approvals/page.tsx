"use client";
/** Approvals inbox (Console Lookout, "Approvals"): requests over an agent's limits; approve once (single-use grant) or reject with a reason. */
import Link from "next/link";
import { ApprovalCard, CONSOLE_EMPTY, CONSOLE_ERROR, EmptyState, ErrorState, LoadingState, PageHeader, StaleNote } from "@/components/qm";
import { useAdminToken, useApprovals, useOrg, useScreenPreview, useVendors } from "@/hooks";

const ORDER: Record<string, number> = { pending: 0, approved: 1, used: 2, rejected: 3, expired: 4 };

export default function ApprovalsPage() {
  const preview = useScreenPreview();
  const p = useApprovals();
  const { vendors } = useVendors();
  const { org } = useOrg();
  const { token } = useAdminToken();
  const list = [...p.approvals].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || b.createdAt.localeCompare(a.createdAt));

  const loading = preview === "loading" || (p.loading && !p.data);
  const failed = preview === "error" || (!loading && !p.data && Boolean(p.error));
  const empty = preview === "empty" || (!loading && !failed && p.data !== undefined && list.length === 0);

  return (
    <>
      <PageHeader
        kicker="CONSOLE"
        title="Approvals"
        description="Requests over an agent's limits wait here. Approving creates a one-time permission for that exact vendor and amount, valid for 10 minutes."
      />
      {(preview === "stale" || p.stale) && !loading && !failed && <StaleNote stale updatedAt={p.updatedAt ?? Date.now()} error={p.error} />}
      {!token && !loading && !failed && p.pending.length > 0 && (
        <p className="qm-screen-note">
          Approving and rejecting for the demo org need its admin token. <Link href="/console/redteam">Set it on the Red-team lab page</Link>
        </p>
      )}
      {loading ? (
        <LoadingState rows={2} label="Checking the approvals queue…" />
      ) : failed ? (
        <ErrorState title={CONSOLE_ERROR.approvals} onRetry={() => void p.refresh()} extra={p.error ? <span className="qm-muted-sm">{p.error}</span> : undefined} />
      ) : empty ? (
        <EmptyState
          title={CONSOLE_EMPTY.approvals.title}
          body={CONSOLE_EMPTY.approvals.body}
          action={
            <Link className="btn btn-primary" href={CONSOLE_EMPTY.approvals.href}>
              {CONSOLE_EMPTY.approvals.cta}
            </Link>
          }
        />
      ) : (
        <>
          <p className="qm-count" role="status">
            {p.pending.length ? `${p.pending.length} waiting for you` : "Nothing waiting"} · {list.length} shown, waiting ones first
          </p>
          <div className="qm-approvals">
            {list.map((a) => {
              const vendor = vendors.find((v) => v.payTo.toLowerCase() === a.payee.toLowerCase());
              return (
                <ApprovalCard
                  key={a.id}
                  approval={a}
                  vendor={vendor}
                  verified={a.kind === "escrow" && !vendor ? true : undefined}
                  busy={p.busy[a.id]}
                  result={p.results[a.id]}
                  explorer={org?.explorer}
                  onApprove={(id) => p.approve(id)}
                  onReject={(id, reason) => p.reject(id, reason)}
                  askReason
                />
              );
            })}
          </div>
        </>
      )}
    </>
  );
}
