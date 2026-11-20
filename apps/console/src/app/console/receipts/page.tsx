"use client";
/** Receipts ledger: finality chips, lineage back to a human signature, CSV export. */
import { ErrorNote, StageChip, TxLink } from "@/components/bare";
import { useReceipts } from "@/hooks";
import { formatTusd, relativeTime, shortHash } from "@/lib/format";

export default function ReceiptsPage() {
  const r = useReceipts();
  return (
    <>
      <h1>Receipts</h1>
      <p>
        <button type="button" onClick={() => void r.exportCsv()} disabled={r.exporting}>
          {r.exporting ? "Exporting…" : "Export CSV"}
        </button>
      </p>
      <ErrorNote error={r.error ?? r.exportError} />
      <table>
        <thead>
          <tr>
            <th scope="col">When</th>
            <th scope="col">Agent</th>
            <th scope="col">Payee</th>
            <th scope="col">Amount</th>
            <th scope="col">Finality</th>
            <th scope="col">Tx</th>
            <th scope="col">Authority (leaf → root)</th>
          </tr>
        </thead>
        <tbody>
          {r.items.map((x) => (
            <tr key={x.id}>
              <td>{relativeTime(x.createdAt)}</td>
              <td>{x.agent}</td>
              <td>{x.payeeLabel}</td>
              <td>{formatTusd(x.amount)}</td>
              <td>
                <StageChip stage={x.stage} /> <small>{x.stageText}</small>
              </td>
              <td>
                <TxLink href={x.explorerUrl} tx={x.tx} />
              </td>
              <td className="mono">{x.authorityChain.length ? x.authorityChain.map(shortHash).join(" → ") : "treasury signature (escrow)"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {r.hasMore && (
        <button type="button" onClick={() => void r.loadMore()}>
          Older receipts
        </button>
      )}
    </>
  );
}
