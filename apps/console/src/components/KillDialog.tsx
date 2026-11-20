"use client";
/** Confirmation for kill switches (useKill). A native <dialog> keeps focus handling accessible. */
import { useEffect, useRef } from "react";
import type { useKill } from "@/hooks";
import { ErrorNote, TxLink } from "./bare";

export function KillDialog({ kill }: { kill: ReturnType<typeof useKill> }) {
  const ref = useRef<HTMLDialogElement>(null);
  const open = kill.status !== "idle";
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal?.();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} onCancel={kill.cancel} aria-labelledby="kill-h">
      <h2 id="kill-h">Are you sure?</h2>
      <p>{kill.description}</p>
      {kill.status === "done" && kill.result && (
        <p role="status">
          Done ({kill.result.status}): <TxLink href={kill.result.explorerUrl} tx={kill.result.tx} />
        </p>
      )}
      <ErrorNote error={kill.error} />
      {kill.status === "confirming" && (
        <button type="button" onClick={() => void kill.confirm()}>
          Yes, freeze it
        </button>
      )}
      {kill.status === "sending" && <p role="status">Sending the guardian transaction…</p>}
      <button type="button" onClick={kill.cancel}>
        {kill.status === "done" ? "Close" : "Cancel"}
      </button>
    </dialog>
  );
}
