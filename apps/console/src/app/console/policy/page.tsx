"use client";
/**
 * Policy assistant (designs/Lab Lookout.dc.html, #policy): a sentence → the gateway's preview (DeepSeek proposes,
 * the gateway checks) → an editable draft with warnings → the human signs it with their own wallet in the setup
 * wizard. The model never signs, and nothing on this page signs either.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { TreeNode } from "@quartermaster/api";
import { Callout, EmptyState, ErrorState, Kicker, LoadingState, PageHeader, amount3 } from "@/components/qm";
import { usePolicyPreview, useTree } from "@/hooks";
import { formatAtomic } from "@/lib/format";
import { PERIOD_LABEL, formFromPolicy, isGuardianAction, plainLines, policyFromForm, saveHandoff, type DraftForm, type PeriodKey } from "./draft";

const EXAMPLES = ["Give Research $5 a day for data vendors only, for 24 hours", "Let Translator spend 0.01 a week on any verified agent", "Freeze anything that pays an unverified vendor"];
const EXAMPLE_FIRST = 'For example: "Give Research $5 a day for data vendors only, for 24 hours."';

interface Warning {
  key: string;
  tone: "accent" | "amber" | "neutral";
  icon: string;
  title: string;
  body: string;
  blocking?: boolean;
  fix?: { label: string; run?: () => void; href?: string };
}

function Field({ label, error, children, hint }: { label: string; error?: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && !error && <span className="field-hint">{hint}</span>}
      {error && (
        <span className="field-hint" style={{ color: "var(--color-accent)" }}>
          <span aria-hidden="true">✕ </span>
          {error}
        </span>
      )}
    </label>
  );
}

export default function PolicyPage() {
  const router = useRouter();
  const p = usePolicyPreview();
  const tree = useTree();
  const [text, setText] = useState(EXAMPLES[0]!);
  const [parentId, setParentId] = useState("");
  const [form, setForm] = useState<DraftForm | null>(null);
  const [edited, setEdited] = useState(false);
  const [guardian, setGuardian] = useState(false);
  const [lastAsked, setLastAsked] = useState("");
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const r = p.result;

  useEffect(() => {
    if (r) {
      setForm(formFromPolicy(r.policy));
      setEdited(false);
    } else setForm(null);
  }, [r]);

  const parents = useMemo(() => tree.nodes.filter((n) => n.status === "active" && n.kind !== "leaf" && n.kind !== "approval"), [tree.nodes]);

  // "Give a narrower budget" in the tree links here with ?parent=<delegation hash>: preselect that budget once the tree
  // has loaded (only if it can still grant: active and not a leaf).
  const [parentFromUrl, setParentFromUrl] = useState(false);
  useEffect(() => {
    if (parentFromUrl || !parents.length) return;
    setParentFromUrl(true);
    let want: string | null = null;
    try {
      want = new URLSearchParams(window.location.search).get("parent");
    } catch {
      want = null;
    }
    const hit = want ? parents.find((n) => n.id.toLowerCase() === want!.toLowerCase()) : undefined;
    if (hit) setParentId(hit.id);
  }, [parentFromUrl, parents]);
  const parent: TreeNode | null = parentId ? (tree.byId.get(parentId) ?? null) : null;
  const parentName = parent ? parent.delegateLabel : "your new treasury";

  const draft = (t = text) => {
    setGuardian(false);
    setLastAsked(t);
    if (isGuardianAction(t)) {
      p.reset();
      setGuardian(true);
      return;
    }
    void p.preview(t, parent ? (parent.id as `0x${string}`) : undefined);
  };

  const parsed = form ? policyFromForm(form) : null;
  const policy = parsed?.policy ?? null;
  const errors = parsed?.errors ?? {};
  const set = <K extends keyof DraftForm>(k: K, v: DraftForm[K]) => {
    setForm((f) => (f ? { ...f, [k]: v } : f));
    setEdited(true);
  };

  const warnings: Warning[] = [];
  if (form && policy) {
    const cap = BigInt(policy.cap);
    if (parent?.remaining && cap > BigInt(parent.remaining)) {
      const left = amount3(parent.remaining);
      warnings.push({
        key: "parent",
        tone: "accent",
        icon: "✕",
        title: `More than ${parent.delegateLabel} has left`,
        body: `${parent.delegateLabel} has ${left} tUSD8 left. A budget can't be bigger than its parent's remainder; payments above that would be refused on chain.`,
        blocking: true,
        fix: { label: `Cap at ${left}`, run: () => set("cap", formatAtomic(parent.remaining!, { minDecimals: 0 }).replace(/,/g, "")) },
      });
    }
    if (policy.maxPerPayment && BigInt(policy.maxPerPayment) > cap)
      warnings.push({ key: "maxper", tone: "amber", icon: "▲", title: "Per-payment limit above the total", body: "One payment can never be larger than the whole budget, so this limit does nothing.", fix: { label: "Match the total", run: () => set("maxPer", form.cap) } });
    if (policy.period && BigInt(policy.period.amount) > cap) warnings.push({ key: "period", tone: "amber", icon: "▲", title: "Per-period limit above the total", body: "The total cap runs out first, so the per-period limit never binds." });
    if (policy.payees === "erc8004-verified" && policy.minReputation < 50) warnings.push({ key: "rep", tone: "amber", icon: "▲", title: "Low reputation minimum", body: `A minimum of ${policy.minReputation} lets low-rated agents be paid.`, fix: { label: "Raise to 70", run: () => set("minRep", "70") } });
    if (policy.payees === "listed") warnings.push({ key: "listed", tone: "amber", icon: "▲", title: "A fixed payee list needs addresses", body: "This console can't add payee addresses yet. Switch to verified agents, or add the list when you sign from the SDK.", blocking: true, fix: { label: "Use verified agents", run: () => set("payees", "erc8004-verified") } });
    const who = tree.nodes.find((n) => n.delegateLabel.toLowerCase() === policy.delegateLabel.toLowerCase() && (n.status === "quarantined" || n.status === "frozen"));
    if (who)
      warnings.push({
        key: "who",
        tone: "amber",
        icon: who.status === "quarantined" ? "▲" : "❄︎",
        title: `${who.delegateLabel} is ${who.status === "quarantined" ? "quarantined" : "frozen"}`,
        body: `${who.statusReason ?? "A guardian stopped it."} The budget can be signed, but ${who.delegateLabel} can't spend until a guardian releases it.`,
        fix: { label: "Review in alerts", href: "/console/alerts" },
      });
  }
  if (form && /\$/.test(lastAsked)) warnings.push({ key: "usd", tone: "neutral", icon: "ⓘ", title: "Dollars read as tUSD8", body: "On testnet, $1 is treated as 1 tUSD8, a test dollar with no value." });
  const serverWarnings = r?.warnings ?? [];
  const blocking = warnings.some((w) => w.blocking) || !policy;
  const fieldErrorCount = Object.keys(errors).length;

  const sign = () => {
    if (!policy) return;
    saveHandoff({ policy, text: lastAsked, at: Date.now() });
    router.push("/console/setup?grant=1");
  };

  return (
    <>
      <PageHeader kicker="TOOLS" title="Policy assistant" />
      <p className="qm-lede">Describe a budget in your own words. The assistant drafts the rules; nothing happens until you sign.</p>

      <form
        className="qm-pol-form"
        onSubmit={(e) => {
          e.preventDefault();
          draft();
        }}
      >
        <label htmlFor="qm-prompt" className="field-label">
          What should this budget allow?
        </label>
        <textarea id="qm-prompt" ref={promptRef} className="input qm-pol-prompt" maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} aria-describedby="qm-prompt-hint" />
        <span id="qm-prompt-hint" className="qm-muted-sm">
          Up to 1,000 characters. The text goes to the assistant only; it can&apos;t move money or sign.
        </span>
        <div className="qm-pol-examples">
          <button type="submit" className="btn btn-primary" disabled={p.status === "loading" || !text.trim()}>
            {p.status === "loading" ? "Drafting…" : "Draft rules"}
          </button>
          <span className="qm-muted-sm">Try:</span>
          {EXAMPLES.map((ex) => (
            <button key={ex} type="button" className="btn btn-secondary qm-pol-ex" onClick={() => setText(ex)}>
              {ex}
            </button>
          ))}
        </div>
      </form>

      {!text.trim() && !r && !guardian && (
        <EmptyState
          title="Start with a sentence."
          body={EXAMPLE_FIRST}
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setText(EXAMPLES[0]!);
                promptRef.current?.focus();
              }}
            >
              Write a budget
            </button>
          }
        />
      )}

      {p.status === "loading" && <LoadingState label="The assistant is drafting the rules…" rows={3} />}
      {p.status === "error" && <ErrorState title="The assistant couldn't draft that." body={`${p.error ?? "Try rephrasing."} Nothing was signed.`} onRetry={() => draft(lastAsked || text)} />}

      {guardian && (
        <Callout
          tone="amber"
          icon="▲"
          title="That's a guardian action, not a budget."
          live
          action={
            <Link href="/console/alerts" className="btn btn-secondary">
              Open kill switches →
            </Link>
          }
        >
          Budgets say what an agent may spend. To stop agents that pay unverified vendors, use the kill switches, or rely on the rule every budget already has: only verified payees can be paid.
        </Callout>
      )}

      {r && form && p.status === "ready" && (
        <div className="qm-pol-result">
          <section className="qm-pol-draft" aria-labelledby="pol-draft-h">
            <div className="qm-lab-panel-head">
              <h2 id="pol-draft-h" className="qm-kicker" data-tone="amber" style={{ fontSize: 11 }}>
                Proposed by the assistant
              </h2>
              <span className="qm-muted-sm">{edited ? "Edited by you" : "Edit anything before you sign"}</span>
            </div>
            <div className="qm-pol-fields">
              <Field label="From" hint={parent ? (parent.remaining ? `${amount3(parent.remaining)} tUSD8 left` : "No cap on this branch") : "Signed by your own wallet"}>
                <select className="input" value={parentId} onChange={(e) => setParentId(e.target.value)}>
                  <option value="">Your treasury</option>
                  {parents.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.delegateLabel} · demo
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="To" error={errors.to}>
                <input className="input" value={form.to} onChange={(e) => set("to", e.target.value)} aria-invalid={!!errors.to || undefined} />
              </Field>
              <Field label="Total budget (tUSD8)" error={errors.cap}>
                <input className="input qm-num" inputMode="decimal" value={form.cap} onChange={(e) => set("cap", e.target.value)} aria-invalid={!!errors.cap || undefined} />
              </Field>
              <Field label="Resets" hint={form.period === "custom" ? `Every ${form.customSeconds} s, as drafted` : undefined}>
                <select className="input" value={form.period} onChange={(e) => set("period", e.target.value as PeriodKey)}>
                  {(Object.keys(PERIOD_LABEL) as PeriodKey[])
                    .filter((k) => k !== "custom" || form.customSeconds > 0)
                    .map((k) => (
                      <option key={k} value={k}>
                        {PERIOD_LABEL[k]}
                      </option>
                    ))}
                </select>
              </Field>
              {form.period !== "none" && (
                <Field label="Per period (tUSD8)" error={errors.periodAmount}>
                  <input className="input qm-num" inputMode="decimal" value={form.periodAmount} onChange={(e) => set("periodAmount", e.target.value)} aria-invalid={!!errors.periodAmount || undefined} />
                </Field>
              )}
              <Field label="Lasts for (hours)" error={errors.hours}>
                <input className="input qm-num" inputMode="decimal" value={form.hours} onChange={(e) => set("hours", e.target.value)} aria-invalid={!!errors.hours || undefined} />
              </Field>
              <Field label="Largest single payment" error={errors.maxPer} hint="Empty means no limit">
                <input className="input qm-num" inputMode="decimal" value={form.maxPer} onChange={(e) => set("maxPer", e.target.value)} aria-invalid={!!errors.maxPer || undefined} />
              </Field>
              <Field label="Who can be paid" hint={form.payees === "erc8004-verified" ? "ERC-8004 identity + reputation" : undefined}>
                <select className="input" value={form.payees} onChange={(e) => set("payees", e.target.value as DraftForm["payees"])}>
                  <option value="erc8004-verified">Verified agents</option>
                  <option value="listed">A fixed list</option>
                </select>
              </Field>
              {form.payees === "erc8004-verified" && (
                <Field label="Minimum reputation (0–100)" error={errors.minRep}>
                  <input className="input qm-num" inputMode="numeric" value={form.minRep} onChange={(e) => set("minRep", e.target.value)} aria-invalid={!!errors.minRep || undefined} />
                </Field>
              )}
            </div>
            <div className="qm-pol-plain">
              <Kicker tone="amber">In plain English</Kicker>
              {policy ? (
                <ul>
                  {(edited ? plainLines(policy) : r.plain).map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
              ) : (
                <p className="qm-muted-sm">Fix the {fieldErrorCount === 1 ? "highlighted field" : `${fieldErrorCount} highlighted fields`} to see the rules.</p>
              )}
            </div>
          </section>

          <section className="qm-pol-side" aria-label="Checks and signing">
            {warnings.map((w) => (
              <Callout
                key={w.key}
                tone={w.tone}
                icon={w.icon}
                title={w.blocking ? `${w.title} (must fix)` : w.title}
                action={
                  w.fix &&
                  (w.fix.href ? (
                    <Link className="btn btn-secondary" href={w.fix.href}>
                      {w.fix.label}
                    </Link>
                  ) : (
                    <button type="button" className="btn btn-secondary" onClick={w.fix.run}>
                      {w.fix.label}
                    </button>
                  ))
                }
              >
                {w.body}
              </Callout>
            ))}
            {serverWarnings.length > 0 && (
              <Callout tone="neutral" icon="ⓘ" title={edited ? "The assistant noted, on its first draft" : "The assistant noted"}>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {serverWarnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </Callout>
            )}
            {policy && !blocking && warnings.length === 0 && serverWarnings.length === 0 && (
              <div className="qm-pol-ok" role="status">
                <span aria-hidden="true">✓ </span>
                {parent ? `Fits inside ${parent.delegateLabel}'s budget and the treasury's rules.` : "Nothing to fix. Read the rules on the left, then sign."}
              </div>
            )}
            <div className="qm-pol-sign">
              <span className="qm-muted-sm">The assistant proposes. You sign, with your own wallet.</span>
              <button type="button" className="btn btn-primary" disabled={blocking} onClick={sign} aria-describedby="pol-sign-note">
                Sign and create budget →
              </button>
              <span id="pol-sign-note" className="qm-muted-sm">
                {blocking
                  ? "Fix the items marked “must fix” first."
                  : parent
                    ? `Budgets in Acme's demo tree are signed by Acme's CFO, so this one becomes the first budget of a treasury you own. Setup takes about a minute; gas is covered.`
                    : `Opens the setup wizard with this as ${parentName}'s first budget. Your wallet signs there; gas is covered.`}
              </span>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
