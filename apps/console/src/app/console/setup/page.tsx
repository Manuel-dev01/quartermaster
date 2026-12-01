"use client";
/**
 * Setup wizard (designs/Lab Lookout.dc.html, #setup): connect a browser wallet (window.ethereum via viem) → the
 * gateway plans a Kernel v3.1 treasury for it → the wallet personal_signs the UserOp hash → our relayer submits it.
 * Every step says its state in words. A policy reviewed in the policy assistant arrives as the first budget.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Addr, Callout, FinalityChip, Kicker, PageHeader, TxLink, WizardStep, amount3, type StepState } from "@/components/qm";
import { useOrg, useSetupWizard } from "@/hooks";
import { formatAtomic, shortHash } from "@/lib/format";
import { clearHandoff, loadHandoff, plainLines, type Policy, type PolicyHandoff } from "../policy/draft";

type Period = "day" | "week" | "month";
const PERIOD_S: Record<Period, number> = { day: 86_400, week: 604_800, month: 2_592_000 };
const DAYS_30 = 2_592_000;

/** The design's quick first budget: Agent, Amount per period, Resets. It lasts 30 days, so the cap is the per-period amount over 30 days. */
function quickPolicy(agent: string, amount: string, period: Period): { policy: Policy | null; error: string | null } {
  const a = amount.trim();
  if (!agent.trim()) return { policy: null, error: "Name the agent that gets the budget." };
  if (!/^\d+(\.\d{1,6})?$/.test(a) || Number(a) <= 0) return { policy: null, error: `"${amount}" isn't an amount in tUSD8 above zero.` };
  const [w, f = ""] = a.split(".");
  const per = BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, "0") || "0");
  const periods = BigInt(DAYS_30 / PERIOD_S[period]);
  return {
    policy: { delegateLabel: agent.trim(), cap: (per * periods).toString(), period: { amount: per.toString(), seconds: PERIOD_S[period] }, expiresInSeconds: DAYS_30, maxPerPayment: null, payees: "erc8004-verified", minReputation: 70 },
    error: null,
  };
}

export default function SetupPage() {
  const w = useSetupWizard();
  const { org } = useOrg();
  const [hasWallet, setHasWallet] = useState<boolean | null>(null);
  const [handoff, setHandoff] = useState<PolicyHandoff | null>(null);
  const [withGrant, setWithGrant] = useState(true);
  const [g, setG] = useState({ agent: "Research", amount: "0.05", period: "day" as Period });

  useEffect(() => {
    setHasWallet(!!(globalThis as { ethereum?: unknown }).ethereum);
    setHandoff(loadHandoff());
  }, []);

  const quick = quickPolicy(g.agent, g.amount, g.period);
  const grant: Policy | null = !withGrant ? null : (handoff?.policy ?? quick.policy);
  const grantError = withGrant && !handoff ? quick.error : null;

  const s = w.step;
  const err = s === "error";
  // Where an error happened follows from what we already have.
  const errAt = !err ? 0 : !w.owner ? 1 : !w.plan ? 2 : !w.result ? 3 : 4;
  const stateOf = (n: 1 | 2 | 3 | 4): StepState => {
    if (errAt === n) return "error";
    if (n === 1) return w.owner ? "done" : s === "connecting" ? "busy" : "current";
    if (n === 2) return w.plan ? "done" : !w.owner ? "waiting" : s === "planning" ? "busy" : "current";
    if (n === 3) return w.result && s === "done" ? "done" : !w.plan ? "waiting" : s === "signing" || s === "submitting" ? "busy" : "current";
    return s === "done" ? "done" : "waiting";
  };
  const retry = () => {
    if (errAt === 1) void w.connect();
    else if (errAt === 2) void w.makePlan(grant ?? undefined);
    else if (errAt === 3) void (w.signature ? w.submit() : w.sign());
  };
  const stage = w.result ? w.result.status : w.signature ? (s === "submitting" ? "submitted" : "signed") : null;

  const errorBox = (n: number) =>
    errAt === n && (
      <Callout
        tone="accent"
        icon="✕"
        title={n === 3 && w.signature ? "The treasury wasn't created." : "That step didn't go through."}
        live
        action={
          <>
            <button type="button" className="btn btn-primary" onClick={retry}>
              Try again
            </button>
            <button type="button" className="btn btn-secondary" onClick={w.back}>
              Back
            </button>
          </>
        }
      >
        {w.error}
        {n === 3 && w.signature ? " If it did go through, trying again is safe: the same signed operation can only run once." : " Nothing was created and you weren't charged."}
      </Callout>
    );

  return (
    <>
      <PageHeader kicker="GET STARTED" title="Set up your treasury" />
      <p className="qm-lede">Four steps to your own treasury on testnet: a Kernel v3.1 smart account owned by your wallet, with Quartermaster&apos;s delegation rules installed. Gas is covered.</p>

      <ol className="qm-steps">
        <WizardStep n={1} title="Connect a wallet" state={stateOf(1)}>
          <p className="qm-step-text">
            {w.owner ? (
              <>
                Connected: browser wallet · <Addr address={w.owner} explorer={org?.explorer} />
              </>
            ) : (
              "Your wallet signs the treasury into existence. It never holds agent money directly, and it doesn't need testnet funds or a network switch: it only signs one message."
            )}
          </p>
          {!w.owner && (
            <>
              <div className="qm-setup-wallets">
                <button type="button" className="btn btn-secondary qm-setup-wallet" onClick={() => void w.connect()} disabled={s === "connecting"}>
                  <span>{s === "connecting" ? "Waiting for the wallet…" : "Browser wallet"}</span>
                  <small>MetaMask, Rabby or any injected wallet</small>
                </button>
                <Link href="/try" className="btn btn-secondary qm-setup-wallet">
                  <span>I don&apos;t have one</span>
                  <small>Try the sandbox instead: no wallet needed</small>
                </Link>
              </div>
              {hasWallet === false && errAt !== 1 && (
                <Callout tone="amber" icon="▲" title="No browser wallet found in this browser.">
                  Install MetaMask or Rabby and reload this page, or use the sandbox, which creates a throwaway key for you. Passkey wallets aren&apos;t offered: Aevum has no P-256 precompile yet.
                </Callout>
              )}
            </>
          )}
          {errorBox(1)}
        </WizardStep>

        <WizardStep n={2} title="Prepare the treasury" state={stateOf(2)}>
          <p className="qm-step-text">
            {w.plan
              ? w.plan.deployed
                ? "This wallet already has a treasury at this address; the plan finishes its setup."
                : "Planned. The address is fixed before anything is deployed."
              : "The gateway works out your treasury's address and the one operation that creates it. Optionally add a first budget."}
          </p>
          {w.plan ? (
            <>
              <div className="qm-setup-kv">
                <span>Treasury</span>
                <Addr address={w.plan.kernel} explorer={org?.explorer} />
                <span className="qm-muted-sm">{w.plan.deployed ? "already deployed" : "not deployed yet"}</span>
              </div>
              <ul className="qm-setup-plan" aria-label="What the operation does">
                {w.plan.steps.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </>
          ) : (
            w.owner && (
              <>
                <label className="qm-row-gap" style={{ fontSize: 14 }}>
                  <input type="checkbox" checked={withGrant} onChange={(e) => setWithGrant(e.target.checked)} style={{ width: 20, height: 20 }} />
                  Include a first budget
                </label>
                {withGrant &&
                  (handoff ? (
                    <div className="qm-lab-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 8 }}>
                      <Kicker tone="amber">From the policy assistant</Kicker>
                      <ul className="qm-setup-plan">
                        {plainLines(handoff.policy).map((l) => (
                          <li key={l}>{l}</li>
                        ))}
                      </ul>
                      <div className="qm-row-gap">
                        <Link href="/console/policy" className="btn btn-ghost">
                          Change it in the policy assistant
                        </Link>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => {
                            clearHandoff();
                            setHandoff(null);
                          }}
                        >
                          Use the quick form instead
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="qm-setup-grant">
                      <label className="field" style={{ flex: "1 1 160px" }}>
                        <span className="field-label">Agent</span>
                        <input className="input" value={g.agent} onChange={(e) => setG({ ...g, agent: e.target.value })} />
                      </label>
                      <label className="field" style={{ flex: "0 1 120px" }}>
                        <span className="field-label">Amount (tUSD8)</span>
                        <input className="input qm-num" inputMode="decimal" value={g.amount} onChange={(e) => setG({ ...g, amount: e.target.value })} aria-invalid={!!grantError || undefined} />
                      </label>
                      <label className="field" style={{ flex: "0 1 140px" }}>
                        <span className="field-label">Resets</span>
                        <select className="input" value={g.period} onChange={(e) => setG({ ...g, period: e.target.value as Period })}>
                          <option value="day">Every day</option>
                          <option value="week">Every week</option>
                          <option value="month">Every 30 days</option>
                        </select>
                      </label>
                      <span style={{ flexBasis: "100%", fontSize: 13 }} role={grantError ? "alert" : undefined}>
                        {grantError ? (
                          <span style={{ color: "var(--color-accent)" }}>✕ {grantError}</span>
                        ) : (
                          quick.policy &&
                          `${quick.policy.delegateLabel} can spend at most ${amount3(quick.policy.period!.amount)} tUSD8 per ${g.period === "month" ? "30 days" : g.period} (${formatAtomic(quick.policy.cap)} over 30 days), only to verified agents with reputation ≥ 70. You can freeze it instantly.`
                        )}
                      </span>
                      <Link className="btn btn-secondary" href="/console/policy">
                        Use the policy assistant
                      </Link>
                    </div>
                  ))}
                <div className="qm-row-gap">
                  <button type="button" className="btn btn-primary" disabled={s === "planning" || !!grantError} onClick={() => void w.makePlan(grant ?? undefined)}>
                    {s === "planning" ? "Preparing…" : "Prepare the treasury"}
                  </button>
                </div>
              </>
            )
          )}
          {errorBox(2)}
        </WizardStep>

        <WizardStep n={3} title="Sign and create" state={stateOf(3)}>
          <p className="qm-step-text">
            {w.result
              ? "Created. Our relayer paid the gas."
              : "Your wallet signs the operation's hash (a personal_sign message, no gas). Then our relayer submits it to Aevum."}
          </p>
          {w.plan && !w.result && (
            <>
              <div className="qm-setup-kv">
                <span>Operation hash</span>
                <span className="qm-lab-mono" title={w.plan.userOpHash}>
                  {shortHash(w.plan.userOpHash)}
                </span>
              </div>
              <div className="qm-row-gap">
                {!w.signature ? (
                  <button type="button" className="btn btn-primary" disabled={s === "signing"} onClick={() => void w.sign()}>
                    {s === "signing" ? "Check your wallet…" : "Sign in your wallet"}
                  </button>
                ) : (
                  <button type="button" className="btn btn-primary" disabled={s === "submitting"} onClick={() => void w.submit()}>
                    {s === "submitting" ? "Creating…" : "Create treasury"}
                  </button>
                )}
              </div>
            </>
          )}
          {stage && (
            <div className="qm-row-gap" role="status">
              <FinalityChip stage={stage} note />
              {w.result && <TxLink tx={w.result.tx} explorerUrl={w.result.explorerUrl} copy />}
            </div>
          )}
          {errorBox(3)}
        </WizardStep>

        <WizardStep n={4} title="Done" state={stateOf(4)} tag={s === "done" ? "DONE" : undefined} last>
          <p className="qm-step-text">{s === "done" ? "Your treasury is live. Connect an agent to start spending inside the rules." : "Your console opens with the budget tree in place."}</p>
          {s === "done" && (
            <div className="qm-row-gap">
              <Link className="btn btn-primary" href="/console">
                Open your console
              </Link>
              <Link className="btn btn-secondary" href="/console/developers">
                Connect an agent
              </Link>
            </div>
          )}
        </WizardStep>
      </ol>

      <div>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            w.reset();
            clearHandoff();
            setHandoff(null);
          }}
        >
          Start over
        </button>
      </div>
    </>
  );
}
