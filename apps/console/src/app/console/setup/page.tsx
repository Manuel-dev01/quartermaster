"use client";
/**
 * Setup wizard (designs/Lab Lookout.dc.html, #setup): connect a browser wallet (window.ethereum via viem) → the
 * gateway plans a Kernel v3.1 treasury for it → the wallet personal_signs the UserOp hash → our relayer submits it.
 * Every step says its state in words. A policy reviewed in the policy assistant arrives as the first budget.
 * Then the first budget for real (useFirstBudget): the browser makes the agent key, the owner's wallet signs the root
 * grant (eth_signTypedData_v4 over Kernel's EIP-712 wrapper), the owner funds the treasury, and the agent key pays a
 * verified vendor from it.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Addr, Amount, Callout, FinalityChip, FinalityLadder, InlineError, Kicker, PageHeader, RefusalCard, TxLink, VerifiedBadge, WizardStep, amount3, reputationOf, type StepState } from "@/components/qm";
import { useFirstBudget, useOrg, useSetupWizard, useVendors } from "@/hooks";
import { formatAtomic, parseTusd, shortHash } from "@/lib/format";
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

/** The wizard's treasury, once it exists on chain. */
const s0 = (w: { step: string; kernel: `0x${string}` | null }) => (w.step === "done" ? w.kernel : null);

export default function SetupPage() {
  const w = useSetupWizard();
  const { org } = useOrg();
  const fb = useFirstBudget(s0(w), w.owner, w.signer);
  const vendors = useVendors();
  const [fund, setFund] = useState("0.1");
  const [vendorKey, setVendorKey] = useState<string | null>(null);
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
    if (n === 3) return s === "done" ? "done" : !w.plan ? "waiting" : s === "signing" || s === "submitting" ? "busy" : "current";
    return s === "done" ? "done" : "waiting";
  };
  const created = s === "done" && !!w.kernel;
  const granted = fb.phase === "granted";
  const balance = fb.treasury ? BigInt(fb.treasury.balance) : null;
  const funded = balance !== null && balance > 0n;
  const paid = fb.payPhase === "paid";
  const fbState: StepState = !created ? "waiting" : granted ? "done" : fb.phase === "error" ? "error" : fb.phase === "idle" ? "current" : "busy";
  const fundState: StepState = !granted ? "waiting" : funded ? "done" : "current";
  const payState: StepState = !granted || !funded ? "waiting" : paid ? "done" : fb.payPhase === "failed" ? "error" : fb.payPhase === "paying" ? "busy" : "current";
  const firstPolicy: Policy | null = grant ?? quick.policy;
  const verified = vendors.verified;
  const chosen = verified.find((v) => v.key === vendorKey) ?? verified[0] ?? null;
  const fundAtomic = (() => {
    try {
      const v = parseTusd(fund);
      return v > 0n ? v : null;
    } catch {
      return null;
    }
  })();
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
      <p className="qm-lede">Your own treasury on testnet in a few steps: a Kernel v3.1 smart account owned by your wallet, with Quartermaster&apos;s delegation rules installed, a first budget for an agent, and a first payment. Gas is covered.</p>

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
            {s === "done" && !w.result
              ? "This wallet's treasury already exists and is set up."
              : w.result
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

        <WizardStep n={4} title="Sign the first budget" state={fbState}>
          <p className="qm-step-text">
            {granted
              ? "Signed and registered. Your agent's key can now spend from your treasury, inside these rules."
              : "This browser makes a key for your agent (kept in this tab only). Your wallet then signs the budget from your treasury to that key: one signature, no gas."}
          </p>
          {created && !granted && firstPolicy && (
            <>
              <ul className="qm-setup-plan" aria-label="The budget you'll sign">
                {(fb.summary.length ? fb.summary : plainLines(firstPolicy)).map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
              <div className="qm-row-gap">
                <button type="button" className="btn btn-primary" disabled={fbState === "busy"} aria-busy={fbState === "busy" || undefined} onClick={() => void fb.sign(firstPolicy)}>
                  {fb.phase === "creating-key" ? "Making the agent key…" : fb.phase === "drafting" ? "Preparing the budget…" : fb.phase === "signing" ? "Check your wallet…" : fb.phase === "registering" ? "Checking the signature…" : fb.phase === "error" ? "Try again" : "Sign the budget in your wallet"}
                </button>
              </div>
              <span className="qm-muted-sm">Your wallet shows a &quot;Kernel&quot; message with one hash: that hash is this exact budget. The wallet may ask to switch to the QDay Aevum testnet first.</span>
            </>
          )}
          {created && !granted && !firstPolicy && <InlineError>{quick.error ?? "Fill in the first budget in step 2."}</InlineError>}
          {fb.phase === "error" && fb.error && (
            <Callout tone="accent" icon="✕" title="The budget wasn't signed." live>
              {fb.error} Nothing can spend from your treasury yet.
            </Callout>
          )}
          {granted && fb.saved && (
            <div className="qm-setup-kv">
              <span>Agent key</span>
              <Addr address={fb.saved.agent} explorer={org?.explorer} />
              <span className="qm-muted-sm">
                {fb.saved.label} · budget <span className="mono">{fb.saved.delegationHash ? shortHash(fb.saved.delegationHash) : ""}</span> ·{" "}
                <Link href={`/console/tree${fb.saved.delegationHash ? `?node=${fb.saved.delegationHash}` : ""}`}>see it in the tree</Link>
              </span>
            </div>
          )}
        </WizardStep>

        <WizardStep n={5} title="Fund your treasury" state={fundState}>
          <p className="qm-step-text">
            {funded ? "Funded. Budgets only cap spending; the money sits in your treasury." : "Send tUSD8 to your treasury's address. Get testnet tUSD8 from the QDay faucet: /faucet <your address> in the QDay Discord."}
          </p>
          {granted && w.kernel && (
            <>
              <div className="qm-setup-kv" role="status" aria-live="polite">
                <span>Treasury</span>
                <Addr address={w.kernel} explorer={org?.explorer} copy />
                <span className="qm-muted-sm">
                  Balance: {balance === null ? (fb.treasuryError ? "couldn't read it" : "reading…") : <Amount value={balance} />} {balance !== null && (funded ? "· ✓ funded" : "· waiting for tUSD8 (checks every 5 s)")}
                </span>
              </div>
              {fb.treasuryError && <InlineError>{fb.treasuryError}</InlineError>}
              {!funded && (
                <div className="qm-setup-grant">
                  <label className="field" style={{ flex: "0 1 140px" }}>
                    <span className="field-label">Amount (tUSD8)</span>
                    <input className="input qm-num" inputMode="decimal" value={fund} onChange={(e) => setFund(e.target.value)} aria-invalid={!fundAtomic || undefined} />
                  </label>
                  <button type="button" className="btn btn-secondary" disabled={!fundAtomic || fb.sendStatus === "sending"} onClick={() => fundAtomic && void fb.sendFromWallet(fundAtomic)}>
                    {fb.sendStatus === "sending" ? "Check your wallet…" : "Send from my wallet"}
                  </button>
                  <a className="btn btn-ghost" href="https://faucet.qday.info" target="_blank" rel="noreferrer">
                    QDay faucet (tQDAY) <span aria-hidden="true">↗</span>
                  </a>
                  {!fundAtomic && <span style={{ flexBasis: "100%", fontSize: 13 }} role="alert">✕ &quot;{fund}&quot; isn&apos;t an amount in tUSD8 above zero.</span>}
                </div>
              )}
              {fb.sendStatus === "sent" && fb.sendTx && (
                <span className="qm-row-gap qm-muted-sm" role="status">
                  Sent from your wallet: <TxLink tx={fb.sendTx} explorerUrl={org?.explorer ? `${org.explorer}${fb.sendTx}` : null} /> {!funded && "· the balance updates when it lands."}
                </span>
              )}
              {fb.sendStatus === "error" && fb.sendError && <InlineError>{fb.sendError}</InlineError>}
            </>
          )}
        </WizardStep>

        <WizardStep n={6} title="Make your first payment" state={payState}>
          <p className="qm-step-text">
            {paid ? "Paid from your own treasury, by your agent's key, inside the budget you signed." : "Your agent's key buys from a verified vendor. The payment goes through the budget's rules on chain; the facilitator pays the gas."}
          </p>
          {granted && funded && !paid && (
            vendors.loading && !vendors.data ? (
              <span className="qm-muted-sm" role="status">Loading vendors…</span>
            ) : vendors.error && !vendors.data ? (
              <InlineError>{vendors.error}</InlineError>
            ) : verified.length === 0 ? (
              <span className="qm-muted-sm">No verified vendors are available right now.</span>
            ) : (
              <>
                <fieldset className="qm-setup-vendors">
                  <legend className="field-label">Pick a verified vendor</legend>
                  {verified.map((v) => (
                    <label key={v.key} className="qm-row-gap" style={{ fontSize: 14, minHeight: 44 }}>
                      <input type="radio" name="first-vendor" checked={chosen?.key === v.key} onChange={() => setVendorKey(v.key)} style={{ width: 20, height: 20 }} />
                      <strong>{v.name}</strong> <VerifiedBadge verified={v.verified} score={reputationOf(v)} /> <span className="qm-muted-sm">{v.price} tUSD8</span>
                    </label>
                  ))}
                </fieldset>
                <div className="qm-row-gap">
                  <button type="button" className="btn btn-primary" disabled={!chosen || fb.payPhase === "paying"} aria-busy={fb.payPhase === "paying" || undefined} onClick={() => chosen && void fb.pay(chosen)}>
                    {fb.payPhase === "paying" ? "Paying…" : fb.payPhase === "failed" ? "Try again" : `Pay ${chosen?.name ?? ""}`}
                  </button>
                </div>
              </>
            )
          )}
          {fb.payment && (
            <>
              <FinalityLadder stage={fb.payment.stage} steps={fb.payment.ladder} startedAt={fb.payment.startedAt} failedReason={fb.payment.reason ?? undefined} />
              {fb.payment.tx && <TxLink tx={fb.payment.tx} explorerUrl={fb.payment.explorerUrl} copy />}
              {fb.payPhase === "failed" && <RefusalCard reason={fb.payment.reason ?? undefined} layer={fb.payment.layer ?? undefined} code={fb.payment.code ?? undefined} />}
            </>
          )}
        </WizardStep>

        <WizardStep n={7} title="Done" state={paid ? "done" : "waiting"} tag={paid ? "DONE" : undefined} last>
          <p className="qm-step-text">{paid ? "Your treasury is live, with a budget, money in it and a first receipt." : "Your console opens with the budget tree in place."}</p>
          {(paid || s === "done") && (
            <div className="qm-row-gap">
              <Link className="btn btn-primary" href="/console/tree">
                Open the budget tree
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
