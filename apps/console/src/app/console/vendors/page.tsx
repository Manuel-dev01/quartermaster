"use client";
/**
 * Vendor directory (designs/Directory Lookout.dc.html, #vendors): the x402 vendors our budgets can pay, with their
 * ERC-8004 verification, reputation and price. Unverified vendors (ShadyData) are shown, dashed, as unpayable.
 */
import { useState } from "react";
import Link from "next/link";
import type { Vendor } from "@quartermaster/api";
import { Addr, CopyButton, EmptyState, ErrorState, PageHeader, Segmented, StaleNote, VerifiedBadge, reputationOf } from "@/components/qm";
import { useOrg, useVendors } from "@/hooks";
import { relativeTime } from "@/lib/format";

type Filter = "all" | "verified" | "unverified";

/** Vendor.price is a decimal tUSD8 string ("0.01"); show at least three decimals like every amount in the console. */
function price3(p: string): string {
  if (!/^\d+(\.\d+)?$/.test(p)) return p;
  const [w, f = ""] = p.split(".");
  return `${w}.${f.padEnd(3, "0")}`;
}

function VendorCard({ v, explorer }: { v: Vendor; explorer: string | null | undefined }) {
  const score = reputationOf(v);
  const rep = v.reputation ?? null;
  const id = `vend-${v.key}`;
  return (
    <article className="qm-vend" data-unverified={!v.verified || undefined} aria-labelledby={`${id}-h`}>
      <div className="qm-vend-top">
        <h2 id={`${id}-h`} className="qm-vend-name">
          {v.name}
        </h2>
        <VerifiedBadge verified={v.verified} reason={v.verifiedReason} blocked={!v.verified} />
      </div>
      <p className="qm-vend-desc">{v.description}</p>
      <div className="qm-vend-rep">
        <div className="qm-vend-rep-row">
          <span>Reputation</span>
          {/* The score is the payee registry's cached one (Vendor.reputation); without it, say what we know. */}
          <span className="qm-num">
            {score !== null ? `${score} / 100` : v.verified ? "✓ clears the minimum" : "✕ below the minimum"}
            {score !== null && <span className="qm-muted-sm">{v.verified ? " · ✓ clears the minimum" : " · ✕ below the minimum"}</span>}
          </span>
        </div>
        {score !== null && (
          <div className="qm-vend-meter" aria-hidden="true">
            <span style={{ width: `${Math.max(0, Math.min(100, score))}%` }} />
          </div>
        )}
        {rep && (
          <span className="qm-muted-sm">
            From {rep.reviews} trusted review{rep.reviews === 1 ? "" : "s"} · refreshed on chain <span suppressHydrationWarning>{relativeTime(rep.updatedAt)}</span>
          </span>
        )}
        <span className="qm-muted-sm">{v.verifiedReason ?? `ERC-8004 agent ${v.agentId}: its registered wallet matches, and its reputation clears the verified-payee minimum.`}</span>
      </div>
      <div className="qm-vend-price">
        <span>
          <span className="qm-vend-price-n">{price3(v.price)}</span>
          <span className="qm-muted-sm"> tUSD8 per call</span>
        </span>
      </div>
      <div className="qm-vend-ids">
        <div className="qm-vend-id-row">
          <span>Identity</span>
          <span className="mono">ERC-8004 agent #{v.agentId}</span>
          <CopyButton text={v.agentId} what={`${v.name}'s agent ID`} />
        </div>
        <div className="qm-vend-id-row">
          <span>Pays to</span>
          <Addr address={v.payTo} explorer={explorer} />
        </div>
      </div>
      {!v.verified && (
        <div className="qm-vend-blocked">
          <span aria-hidden="true">✕ </span>Payments to {v.name} are refused by the chain, whatever an agent is told.{" "}
          <Link href="/console/redteam">See the red-team case →</Link>
        </div>
      )}
    </article>
  );
}

export default function VendorsPage() {
  const v = useVendors();
  const { org } = useOrg();
  const [filter, setFilter] = useState<Filter>("all");
  const list = filter === "verified" ? v.verified : filter === "unverified" ? v.unverified : v.vendors;

  return (
    <>
      <PageHeader kicker="DIRECTORY" title="Vendors" />
      <div className="qm-lab-bar">
        <p className="qm-lede" style={{ maxWidth: "56ch" }}>
          Agents your budgets can pay. Verification is an on-chain ERC-8004 identity plus a reputation score. Unverified agents can&apos;t be paid by any Acme budget.
        </p>
        <Segmented
          label="Filter vendors"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: `All${v.data ? ` (${v.vendors.length})` : ""}` },
            { value: "verified", label: `Verified${v.data ? ` (${v.verified.length})` : ""}` },
            { value: "unverified", label: `Unverified${v.data ? ` (${v.unverified.length})` : ""}` },
          ]}
        />
      </div>
      <StaleNote stale={v.stale} updatedAt={v.updatedAt} error={v.error} />

      {v.loading && !v.data ? (
        <div className="qm-vend-grid" role="status" aria-label="Loading the vendor directory">
          {[1, 0.7, 0.45].map((o) => (
            <div key={o} className="qm-skel qm-vend-skel" style={{ opacity: o }} aria-hidden="true" />
          ))}
          <span className="sr-only">Loading the vendor directory…</span>
        </div>
      ) : v.error && !v.data ? (
        <ErrorState
          title="We couldn't load the vendor directory."
          body={`${v.error} Payments to vendors you already use still work; the chain checks verification at payment time. Try again in a moment.`}
          onRetry={() => void v.refresh()}
        />
      ) : list.length === 0 ? (
        <EmptyState
          title="No vendors match."
          body="Try a different filter. Only verified agents can be paid by your budgets."
          action={
            filter !== "all" && (
              <button type="button" className="btn btn-primary" onClick={() => setFilter("all")}>
                Show all vendors
              </button>
            )
          }
        />
      ) : (
        <div className="qm-vend-grid">
          {list.map((x) => (
            <VendorCard key={x.key} v={x} explorer={org?.explorer} />
          ))}
        </div>
      )}
    </>
  );
}
