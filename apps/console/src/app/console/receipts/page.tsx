"use client";
/**
 * Receipts ledger (Console Lookout, "Receipts ledger"): search and filters, the ledger rows, CSV / JSON export, and the
 * receipt drawer with the authority chain (labels and signatures from the gateway), finality and the signed receipt.
 */
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import type { FinalityStage } from "@quartermaster/api";
import { CONSOLE_EMPTY, CONSOLE_ERROR, EmptyState, ErrorState, InlineError, LoadingState, PageHeader, ReceiptDrawer, ReceiptRow, StaleNote, cap1 } from "@/components/qm";
import { useLineage, useReceipts, useScreenPreview } from "@/hooks";
import { downloadText } from "@/lib/api";
import { STAGE_LABEL } from "@/lib/format";

const STAGES: FinalityStage[] = ["signed", "submitted", "sequenced", "virtual", "verified", "failed", "orphaned"];

export default function ReceiptsPage() {
  const preview = useScreenPreview();
  const rc = useReceipts({ pageSize: 50 });
  const [q, setQ] = useState("");
  const [agent, setAgent] = useState("");
  const [stage, setStage] = useState<"" | FinalityStage>("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [okAt, setOkAt] = useState<number | null>(null);
  const lineage = useLineage(openId);

  useEffect(() => {
    if (!rc.error && rc.items.length) setOkAt(Date.now());
  }, [rc.items, rc.error]);

  const agents = useMemo(() => [...new Set(rc.items.map((r) => r.agent))].sort((a, b) => a.localeCompare(b)), [rc.items]);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rc.items.filter(
      (r) =>
        (!agent || r.agent === agent) &&
        (!stage || r.stage === stage) &&
        (!needle || [r.payeeLabel, r.purposeText ?? "", r.purpose ?? "", r.tx ?? "", r.agent, r.id, r.payee].join(" ").toLowerCase().includes(needle)),
    );
  }, [rc.items, q, agent, stage]);
  const open = openId ? (rc.items.find((r) => r.id === openId) ?? null) : null;

  const loading = preview === "loading" || (rc.loading && !rc.items.length);
  const failed = preview === "error" || (!loading && !rc.items.length && Boolean(rc.error));
  const empty = preview === "empty" || (!loading && !failed && rc.items.length === 0);
  const stale = preview === "stale" || (Boolean(rc.error) && rc.items.length > 0);
  const filtered = Boolean(q.trim() || agent || stage);

  const exportJson = () => downloadText(`quartermaster-receipts-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(rows, null, 2), "application/json");

  return (
    <>
      <PageHeader kicker="CONSOLE" title="Receipts ledger" description="Every payment with its proof: who paid whom, under which budget, and how final it is." />
      {stale && !loading && !failed && <StaleNote stale updatedAt={okAt ?? Date.now()} error={rc.error} />}
      {loading ? (
        <LoadingState rows={6} label="Reading the ledger…" />
      ) : failed ? (
        <ErrorState title={CONSOLE_ERROR.receipts} onRetry={() => void rc.refresh()} extra={rc.error ? <span className="qm-muted-sm">{rc.error}</span> : undefined} />
      ) : empty ? (
        <EmptyState
          title={CONSOLE_EMPTY.receipts.title}
          body={CONSOLE_EMPTY.receipts.body}
          action={
            <Link className="btn btn-primary" href={CONSOLE_EMPTY.receipts.href}>
              {CONSOLE_EMPTY.receipts.cta}
            </Link>
          }
        />
      ) : (
        <>
          <div className="qm-filters" role="search" aria-label="Filter receipts">
            <label className="field qm-grow">
              <span className="field-label">Search</span>
              <input className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Vendor, purpose or tx" />
            </label>
            <label className="field">
              <span className="field-label">Agent</span>
              <select className="input" value={agent} onChange={(e) => setAgent(e.target.value)}>
                <option value="">All agents</option>
                {agents.map((a) => (
                  <option key={a} value={a}>
                    {cap1(a)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Finality</span>
              <select className="input" value={stage} onChange={(e) => setStage(e.target.value as "" | FinalityStage)}>
                <option value="">All stages</option>
                {STAGES.map((s) => (
                  <option key={s} value={s}>
                    {STAGE_LABEL[s]}
                  </option>
                ))}
              </select>
            </label>
            <div className="qm-filters-actions">
              <button type="button" className="btn btn-secondary" onClick={() => void rc.exportCsv()} disabled={rc.exporting} aria-busy={rc.exporting || undefined}>
                {rc.exporting ? "Exporting…" : "Export CSV"}
              </button>
              <button type="button" className="btn btn-secondary" onClick={exportJson} disabled={!rows.length}>
                Export JSON
              </button>
            </div>
          </div>
          {rc.exportError && <InlineError>Couldn&apos;t export the CSV: {rc.exportError}</InlineError>}
          <p className="qm-count" role="status" aria-live="polite">
            {filtered ? `${rows.length} of ${rc.items.length} receipts match` : `${rc.items.length} receipt${rc.items.length === 1 ? "" : "s"}${rc.hasMore ? " loaded" : ""}`}
            {" · "}CSV is the gateway&apos;s signed export; JSON is what&apos;s shown.
          </p>
          <div className="qm-split">
            <div className="qm-split-main qm-ledger">
              <div className="qm-ledger-head" aria-hidden="true">
                <span>TIME</span>
                <span>AGENT → VENDOR</span>
                <span>AMOUNT</span>
                <span>PURPOSE</span>
                <span>FINALITY</span>
                <span>RECORD</span>
              </div>
              {rows.map((r) => (
                <div key={r.id} data-id={r.id}>
                <ReceiptRow
                  receipt={r}
                  showDate
                  purposeText={r.purposeText}
                  selected={r.id === openId}
                  onOpen={(id) => {
                    setOpenId(id);
                    setFocusKey(`${id}:${Date.now()}`);
                  }}
                />
                </div>
              ))}
              {!rows.length && <p className="qm-empty-line">No receipts match these filters.</p>}
              {rc.hasMore && (
                <div className="qm-ledger-more">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={loadingMore}
                    onClick={() => {
                      setLoadingMore(true);
                      void rc.loadMore().finally(() => setLoadingMore(false));
                    }}
                  >
                    {loadingMore ? "Loading…" : "Load older receipts"}
                  </button>
                  {filtered && <span className="qm-muted-sm">Filters apply to the receipts loaded so far.</span>}
                </div>
              )}
            </div>
            {open && (
              <ReceiptDrawer
                receipt={open}
                lineage={lineage.lineage}
                lineageError={lineage.error}
                onRetryLineage={lineage.retry}
                focusKey={focusKey}
                onClose={() => {
                  const id = open.id;
                  setOpenId(null);
                  requestAnimationFrame(() => {
                    for (const el of document.querySelectorAll<HTMLElement>(".qm-ledger [data-id]")) if (el.dataset.id === id) el.querySelector<HTMLButtonElement>("button.qm-rrow-who")?.focus();
                  });
                }}
              />
            )}
          </div>
        </>
      )}
    </>
  );
}
