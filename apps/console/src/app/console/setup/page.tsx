"use client";
/** Setup wizard for a visitor's own treasury: connect → plan → sign the UserOp hash → submit. */
import { ErrorNote, TxLink } from "@/components/bare";
import { useSetupWizard } from "@/hooks";
import { shortAddress } from "@/lib/format";

export default function SetupPage() {
  const w = useSetupWizard();
  return (
    <>
      <h1>Your own treasury</h1>
      <p>Deploy a Kernel v3.1 treasury owned by your wallet, with the Quartermaster DelegationManager installed. Your wallet signs; our relayer pays the gas.</p>
      <ol>
        <li>
          Connect a wallet.{" "}
          {w.owner ? (
            <span className="mono">{shortAddress(w.owner)}</span>
          ) : (
            <button type="button" disabled={w.step === "connecting"} onClick={() => void w.connect()}>
              {w.step === "connecting" ? "Waiting for the wallet…" : "Connect wallet"}
            </button>
          )}
        </li>
        <li>
          Prepare the deployment.{" "}
          <button type="button" disabled={!w.owner || w.step === "planning"} onClick={() => void w.makePlan()}>
            {w.step === "planning" ? "Preparing…" : "Prepare"}
          </button>
          {w.plan && (
            <>
              <p>
                Treasury address: <span className="mono">{w.plan.kernel}</span> {w.plan.deployed ? "(already deployed)" : "(not deployed yet)"}
              </p>
              <ul>
                {w.plan.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </>
          )}
        </li>
        <li>
          Sign it in your wallet.{" "}
          <button type="button" disabled={!w.plan || w.step === "signing"} onClick={() => void w.sign()}>
            {w.step === "signing" ? "Check your wallet…" : "Sign"}
          </button>
          {w.signature && <span> Signed.</span>}
        </li>
        <li>
          Submit.{" "}
          <button type="button" disabled={!w.signature || w.step === "submitting" || w.step === "done"} onClick={() => void w.submit()}>
            {w.step === "submitting" ? "Submitting…" : "Submit"}
          </button>
          {w.result && (
            <span>
              {" "}
              {w.result.status}: <TxLink href={w.result.explorerUrl} tx={w.result.tx} />
            </span>
          )}
        </li>
      </ol>
      <ErrorNote error={w.error} />
      {w.step === "error" && (
        <button type="button" onClick={w.back}>
          Back
        </button>
      )}
    </>
  );
}
