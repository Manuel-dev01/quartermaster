"use client";
/**
 * Confirmation for useKill()'s request → confirm flow, styled with the qm Dialog. New screens should prefer
 * <KillSwitchButton> (it owns its confirm step and asks for the reason) wired to useKill().send.
 */
import type { useKill } from "@/hooks";
import { Dialog, InlineError, TxLink } from "@/components/qm";

export function KillDialog({ kill }: { kill: ReturnType<typeof useKill> }) {
  const open = kill.status !== "idle";
  const done = kill.status === "done";
  return (
    <Dialog
      open={open}
      onClose={kill.status === "sending" ? () => {} : kill.cancel}
      title={done ? "Done." : "Are you sure?"}
      tone="accent"
      actions={
        <>
          {kill.status === "confirming" && (
            <button type="button" className="btn btn-danger" onClick={() => void kill.confirm()}>
              Yes, freeze it
            </button>
          )}
          {kill.status === "sending" && (
            <button type="button" className="btn btn-danger" disabled aria-busy>
              Sending the guardian transaction…
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={kill.cancel} disabled={kill.status === "sending"}>
            {done || kill.status === "error" ? "Close" : "Cancel"}
          </button>
        </>
      }
    >
      <p className="qm-dialog-body">{kill.description}</p>
      {done && kill.result && (
        <p role="status" className="qm-dialog-body">
          Guardian transaction {kill.result.status}: <TxLink tx={kill.result.tx} explorerUrl={kill.result.explorerUrl} />
        </p>
      )}
      {kill.error && <InlineError>{kill.error}</InlineError>}
    </Dialog>
  );
}
