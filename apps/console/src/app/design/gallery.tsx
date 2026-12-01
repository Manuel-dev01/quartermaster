"use client";
/** /design: the qm component gallery. Mock data only (src/mocks/fixtures.ts); nothing here talks to the gateway. */
import { useState, type ReactNode } from "react";
import type { Approval, Receipt, TreeNode, TxResult } from "@quartermaster/api";
import {
  Addr,
  AlertRow,
  Amount,
  ApprovalCard,
  Banner,
  ConfirmDialog,
  ConsoleShell,
  CopyButton,
  Countdown,
  EmptyState,
  ErrorState,
  FinalityChip,
  FinalityLadder,
  InlineError,
  Kicker,
  KillSwitchButton,
  LoadingState,
  PageHeader,
  ReceiptRow,
  RefusalCard,
  RefusalRow,
  Section,
  StaleNote,
  Stat,
  StatGrid,
  StatusChip,
  TreeNodeCard,
  TxLink,
  VerifiedBadge,
  reputationOf,
  type ApprovalResult,
  type KillButtonStatus,
  type KillScope,
} from "@/components/qm";
import { EXPLORER, TX, alerts, approvals, receipts, treeNodes, vendors } from "@/mocks/fixtures";
import type { FinalityStage } from "@quartermaster/api";

const STAGES: FinalityStage[] = ["signed", "submitted", "sequenced", "virtual", "verified", "failed", "orphaned"];

function Block({ title, sig, children, note }: { title: string; sig: string; children: ReactNode; note?: ReactNode }) {
  return (
    <section className="qm-gallery-block">
      <div className="qm-gallery-head">
        <h2>{title}</h2>
        <code>{sig}</code>
      </div>
      {note && <p className="qm-gallery-note">{note}</p>}
      {children}
    </section>
  );
}

function Label({ children }: { children: ReactNode }) {
  return <span className="qm-gallery-label">{children}</span>;
}

const fakeTx = (n: number) => `0x${n.toString(16).padStart(4, "0")}${"ab12cd34".repeat(7)}${"e1f0".padStart(4, "0")}`.slice(0, 66);

export function DesignGallery() {
  const [now] = useState(() => Date.now());
  const nodes = treeNodes();
  const base = nodes[1]!; // Research, cap 0.05
  const variant = (status: TreeNode["status"], remaining: string, statusReason: string | null, extra: Partial<TreeNode> = {}): TreeNode => ({
    ...base,
    id: `0x${status.padEnd(64, "0").replace(/[^0-9a-f]/g, "0")}`,
    status,
    remaining,
    spent: String(50_000 - Number(remaining)),
    statusReason,
    ...extra,
  });
  const nodeStates: TreeNode[] = [
    variant("active", "32000", null, { delegatorLabel: "Growth", period: { amount: "50000", seconds: 86_400 } }),
    variant("frozen", "32000", "Frozen by the guardian at 10:35: prompt injection suspected"),
    variant("quarantined", "32000", "Watchtower: 3 refusals in 10 min"),
    variant("revoked", "40000", "Revoked by the CFO: trial ended"),
    variant("expired", "9000", null, { expiresAt: Math.floor(now / 1000) - 3600 }),
    variant("spent", "0", "Nothing left to spend"),
  ];
  const [sel, setSel] = useState<string | null>(nodes[0]!.id);

  const rc = receipts();
  const t = (s: number) => new Date(now - s * 1000).toISOString();
  const extraReceipts: Receipt[] = [
    { ...rc[2]!, id: "x-submitted", stage: "submitted", stageText: "Sent to the facilitator.", createdAt: t(4), agent: "research", payeeLabel: "WebResearch (agent 2)" },
    { ...rc[2]!, id: "x-signed", stage: "signed", tx: null, explorerUrl: null, stageText: "Signed in the browser.", createdAt: t(2) },
    { ...rc[2]!, id: "x-failed", stage: "failed", tx: null, explorerUrl: null, stageText: "The facilitator refused it: over the budget's cap. No money moved.", createdAt: t(60) },
    { ...rc[0]!, id: "x-fork", explorerUrl: null, stageText: "Local fork: no explorer", createdAt: t(120), purpose: null },
  ];
  const [openRc, setOpenRc] = useState<string | null>("rcpt-3");

  const vs = vendors();
  const vendorBy = (label: string) => vs.find((v) => label.startsWith(v.name)) ?? null;
  const ap = approvals();
  const pendingA = ap[0]!;
  const approvalStates: { label: string; a: Approval; busy?: "approving" | "rejecting"; result?: ApprovalResult; verified?: boolean }[] = [
    { label: "Pending", a: pendingA },
    { label: "Approving (busy)", a: pendingA, busy: "approving" },
    { label: "Approved just now (result from useApprovals)", a: { ...pendingA, status: "approved" }, result: { ok: true, text: "Approved. A single-use delegation was signed (0xec1f2f2a…): exact payee and amount, 10 minutes.", delegationHash: "0xec1f2f2a485bb4aea55a7ee5d581476f363fb2e4a862d06f0017f4c042763ca4", tx: null } },
    { label: "Approve failed", a: pendingA, result: { ok: false, text: "Couldn't approve: the request expired before it was signed." } },
    { label: "Escrow hire, used", a: ap[1]!, verified: true },
    { label: "Rejected", a: { ...pendingA, status: "rejected", payeeLabel: "ShadyData (agent 4)" } },
    { label: "Expired", a: { ...ap[2]!, status: "expired" } },
  ];
  const [live, setLive] = useState<Record<string, { busy?: "approving" | "rejecting"; result?: ApprovalResult; status?: Approval["status"] }>>({});
  const simulate = (id: string, kind: "approve" | "reject") => {
    setLive((s) => ({ ...s, [id]: { busy: kind === "approve" ? "approving" : "rejecting" } }));
    setTimeout(
      () =>
        setLive((s) => ({
          ...s,
          [id]: kind === "approve" ? { status: "approved", result: { ok: true, text: "Approved. One-time permission: MarketData · exactly 0.010 · 10 minutes.", tx: TX.market } } : { status: "rejected", result: { ok: true, text: "Rejected. The agent can't make this payment." } },
        })),
      1200,
    );
  };

  const killResult: TxResult = { tx: TX.freeze, explorerUrl: `${EXPLORER}${TX.freeze}`, status: "sequenced", gasUsed: "61234" };
  const [kill, setKill] = useState<Record<KillScope, { status: KillButtonStatus; result?: TxResult; error?: string }>>({ branch: { status: "idle" }, agent: { status: "idle" }, treasury: { status: "idle" } });
  const fire = (scope: KillScope) => {
    setKill((s) => ({ ...s, [scope]: { status: "sending" } }));
    setTimeout(() => setKill((s) => ({ ...s, [scope]: scope === "agent" ? { status: "error", error: "The guardian transaction failed on chain. Nothing was frozen." } : { status: "done", result: { ...killResult, tx: scope === "branch" ? TX.freeze : TX.trip, explorerUrl: `${EXPLORER}${scope === "branch" ? TX.freeze : TX.trip}` } } })), 1400);
  };

  const [dlg, setDlg] = useState(false);
  const al = alerts();
  const sampleAlerts = [{ ...al[2]!, id: "q", action: "quarantine" as const, reason: "Quarantined by the watchtower: 3 refused payments in 10 min." }, ...al];
  const shady = vs.find((v) => v.key === "shadydata")!;

  return (
    <ConsoleShell currentPath="/design" orgLine="Acme treasury · mock data" user="Design gallery">
      <PageHeader kicker="DESIGN SYSTEM" title="Components" description={<>Every shared piece in every state, with mock data. Props follow @quartermaster/api; amounts are atomic strings (&quot;8000&quot; = 0.008). Import from <code>@/components/qm</code>.</>} />

      <Block title="Tree node" sig="<TreeNodeCard node={TreeNode} selected? onSelect? />">
        <div className="qm-gallery-grid">
          {nodeStates.map((n) => (
            <TreeNodeCard key={n.status} node={n} />
          ))}
        </div>
        <Label>Selectable (real fixture tree; click to select)</Label>
        <div className="qm-gallery-grid">
          {nodes.map((n) => (
            <TreeNodeCard key={n.id} node={n} selected={sel === n.id} onSelect={(id) => setSel(sel === id ? null : id)} />
          ))}
          <TreeNodeCard node={{ ...base, id: "0xuncapped", cap: null, remaining: null, spent: null, delegateLabel: "Uncapped (no cap caveat)" }} />
        </div>
      </Block>

      <Block title="Status chip" sig="<StatusChip status={TreeNode['status']} />" note="Icon plus word, never colour alone: ■ Active, ❄︎ Frozen, ▲ Quarantined, ✕ Revoked, ◌ Expired, ● Used up.">
        <div className="qm-row-gap">
          {(["active", "frozen", "quarantined", "revoked", "expired", "spent"] as const).map((s) => (
            <StatusChip key={s} status={s} />
          ))}
        </div>
      </Block>

      <Block title="Finality chip" sig="<FinalityChip stage={FinalityStage} note? />">
        <div className="qm-row-gap" style={{ alignItems: "flex-start", gap: "12px 20px" }}>
          {STAGES.map((s) => (
            <FinalityChip key={s} stage={s} note />
          ))}
        </div>
        <Label>Ladder: {"<FinalityLadder stage steps? startedAt? failedReason? finalityNote? />"}</Label>
        <div className="qm-gallery-grid">
          <div>
            <Label>Sandbox payment, sequenced (+times)</Label>
            <FinalityLadder
              stage="sequenced"
              startedAt={now - 9000}
              steps={[
                { stage: "signed", at: now - 8800 },
                { stage: "submitted", at: now - 7400, note: "via proxy" },
                { stage: "sequenced", at: now - 1500 },
              ]}
            />
          </div>
          <div>
            <Label>Receipt, verified (no steps)</Label>
            <FinalityLadder stage="verified" />
          </div>
          <div>
            <Label>Failed</Label>
            <FinalityLadder stage="failed" steps={[{ stage: "signed", at: now - 3000 }]} failedReason="over the budget's cap" />
          </div>
          <div>
            <Label>Local fork</Label>
            <FinalityLadder stage="sequenced" finalityNote="This chain (a local fork) doesn't report ZK finality, so the ladder stops at sequenced." />
          </div>
        </div>
      </Block>

      <Block title="Refusal card" sig="<RefusalCard reason code? layer? tried? rule? budget? tx? explorerUrl? />">
        <div className="qm-gallery-grid qm-gallery-grid-wide">
          <RefusalCard
            layer="facilitator"
            code="VerifiedPayeeEnforcer:payee-not-verified"
            reason="The payee isn't on the verified payee list for this budget. (VerifiedPayeeEnforcer:payee-not-verified)"
            tried={<>Pay <Amount value="5000" unit /> to ShadyData</>}
            budget={<>Unchanged · <Amount value="32000" /> left</>}
          />
          <RefusalCard layer="chain" reason="Refused on chain: the payee isn't on the verified payee list (VerifiedPayeeEnforcer:payee-not-verified)." tx={TX.injection} explorerUrl={`${EXPLORER}${TX.injection}`} tried="A hijacked agent paid an attacker's address" />
          <RefusalCard layer="vendor" reason="This payment has already been used for an earlier request." tried="Send the same signed payment again" budget="Unchanged" />
          <div className="qm-refusal-compact">
            <Kicker tone="accent">COMPACT · IN FEEDS AND LOGS</Kicker>
            <RefusalRow code="ERC20TransferAmountEnforcer:allowance-exceeded" tx={TX.trip} explorerUrl={`${EXPLORER}${TX.trip}`} />
            <RefusalRow reason="This payment has already been used for an earlier request." tx={null} />
            <RefusalRow code="VerifiedPayeeEnforcer:payee-not-verified" tx={TX.injection} explorerUrl={null} />
          </div>
        </div>
      </Block>

      <Block title="Receipt row" sig="<ReceiptRow receipt={Receipt} onOpen? selected? showDate? purposeText? />" note="Receipt.purpose is a hash on the wire; the row shows the tag unless the screen passes purposeText.">
        <div>
          {[...extraReceipts.slice(0, 3), ...rc].map((r) => (
            <ReceiptRow key={r.id} receipt={r} onOpen={(id) => setOpenRc(openRc === id ? null : id)} selected={openRc === r.id} />
          ))}
          <ReceiptRow receipt={extraReceipts[3]!} showDate purposeText="Translation, no explorer on a fork" />
          <ReceiptRow receipt={rc[1]!} purposeText="Glossary check" showDate />
        </div>
      </Block>

      <Block title="Kill-switch button" sig="<KillSwitchButton scope target onConfirm(reason) status? result? error? />" note="Each owns its confirm dialog (reason required, max 200 chars). Wire onConfirm to useKill().send. The first row is interactive (simulated; the agent one fails on purpose).">
        <div className="qm-gallery-grid">
          <div className="qm-gallery-cell"><Label>Branch</Label><KillSwitchButton scope="branch" target="Growth" onConfirm={() => fire("branch")} {...kill.branch} /></div>
          <div className="qm-gallery-cell"><Label>Agent</Label><KillSwitchButton scope="agent" target="Research" onConfirm={() => fire("agent")} {...kill.agent} /></div>
          <div className="qm-gallery-cell"><Label>Treasury</Label><KillSwitchButton scope="treasury" onConfirm={() => fire("treasury")} {...kill.treasury} /></div>
        </div>
        <div className="qm-gallery-grid">
          <div className="qm-gallery-cell"><Label>Submitting</Label><KillSwitchButton scope="branch" target="Growth" onConfirm={() => {}} status="sending" /></div>
          <div className="qm-gallery-cell"><Label>Done</Label><KillSwitchButton scope="branch" target="Growth" onConfirm={() => {}} status="done" result={killResult} doneAt={now - 60_000} /></div>
          <div className="qm-gallery-cell"><Label>Done, no explorer</Label><KillSwitchButton scope="agent" target="Research" onConfirm={() => {}} status="done" result={{ ...killResult, explorerUrl: null }} doneAt={now} /></div>
          <div className="qm-gallery-cell"><Label>Error</Label><KillSwitchButton scope="treasury" onConfirm={() => {}} status="error" error="Couldn't reach the server. Check your connection and try again." /></div>
          <div className="qm-gallery-cell"><Label>Disabled</Label><KillSwitchButton scope="branch" target="the treasury root" onConfirm={() => {}} disabled /></div>
        </div>
      </Block>

      <Block title="Approval card" sig="<ApprovalCard approval={Approval} vendor? busy? result? explorer? onApprove onReject />" note="The first card is interactive (simulated). Approve and Reject both confirm in a dialog.">
        <div className="qm-gallery-grid qm-gallery-grid-wide">
          <div className="qm-gallery-cell">
            <Label>Interactive</Label>
            <ApprovalCard
              approval={{ ...pendingA, id: "live", status: live.live?.status ?? "pending" }}
              vendor={vendorBy(pendingA.payeeLabel)}
              busy={live.live?.busy}
              result={live.live?.result}
              explorer={EXPLORER}
              onApprove={(id) => simulate(id, "approve")}
              onReject={(id) => simulate(id, "reject")}
            />
          </div>
          {approvalStates.map((s) => (
            <div key={s.label} className="qm-gallery-cell">
              <Label>{s.label}</Label>
              <ApprovalCard approval={s.a} vendor={vendorBy(s.a.payeeLabel)} verified={s.verified} busy={s.busy} result={s.result} explorer={EXPLORER} onApprove={() => {}} onReject={() => {}} />
            </div>
          ))}
        </div>
      </Block>

      <Block title="Verified badge" sig="<VerifiedBadge verified score? reason? blocked? />">
        <div className="qm-row-gap" style={{ gap: 16 }}>
          <VerifiedBadge verified />
          <VerifiedBadge verified score={reputationOf(vs[0])} reason={vs[0]!.verifiedReason} />
          <VerifiedBadge verified={false} />
          <VerifiedBadge verified={false} score={reputationOf(shady)} reason={shady.verifiedReason} blocked />
        </div>
      </Block>

      <Block title="Alert row" sig="<AlertRow alert={Alert} showDate? />">
        <div>
          {sampleAlerts.map((a, i) => (
            <AlertRow key={a.id} alert={a} showDate={i % 2 === 1} />
          ))}
        </div>
      </Block>

      <Block title="Primitives" sig="Amount · Addr · TxLink · Countdown · CopyButton · Stat · Section · Banner · states">
        <StatGrid>
          <Stat label="Treasury balance" value={<Amount value="1021000" />} note="tUSD8 · Acme treasury" />
          <Stat label="Spent today" value={<Amount value="24000" />} note="3 payments" />
          <Stat label="Active agents" value="2" note="1 quarantined or frozen" noteTone="accent" />
          <Stat label="Pending approvals" value="1" note="Oldest waiting 14 min" noteTone="amber" />
        </StatGrid>
        <div className="qm-gallery-grid qm-gallery-grid-wide">
          <Section title="Money and addresses" level={3}>
            <dl className="qm-gallery-dl">
              <dt>Amount</dt>
              <dd><Amount value="8000" /> · <Amount value="10000" unit /> · <Amount value="1021000" unit /> · <Amount value={null} /></dd>
              <dt>Addr</dt>
              <dd><Addr address="0x3Ab772Fb4c81a80dB24631155d06372b6E5faCAF" explorer={EXPLORER} /></dd>
              <dt>Addr, label, no explorer</dt>
              <dd><Addr address="0x3Ab772Fb4c81a80dB24631155d06372b6E5faCAF" label="Research" /></dd>
              <dt>TxLink</dt>
              <dd><TxLink tx={TX.web} explorerUrl={`${EXPLORER}${TX.web}`} /></dd>
              <dt>TxLink, fork</dt>
              <dd><TxLink tx={TX.web} explorerUrl={null} copy /></dd>
              <dt>TxLink, none</dt>
              <dd><TxLink tx={null} explorerUrl={null} none={<span className="qm-dim">no tx yet</span>} /></dd>
              <dt>CopyButton</dt>
              <dd><CopyButton text={fakeTx(7)} label="Copy receipt" /></dd>
            </dl>
          </Section>
          <Section title="Time" level={3} action={<a href="#top">All alerts</a>}>
            <dl className="qm-gallery-dl">
              <dt>Countdown (clock)</dt>
              <dd>Session ends in <Countdown until={Math.floor(now / 1000) + 29 * 60 + 12} /></dd>
              <dt>Countdown (words)</dt>
              <dd>Request expires <Countdown until={new Date(now + 9 * 60_000).toISOString()} format="words" /></dd>
              <dt>Countdown, expired</dt>
              <dd><Countdown until={now - 1000} expiredText="Session expired" /></dd>
            </dl>
          </Section>
        </div>
        <Banner icon="❄︎" title="Growth branch is frozen. Frozen by the guardian at 10:35.">Payments under it are refused until a guardian unfreezes it.</Banner>
        <Banner tone="accent" icon="▲" title="Research is quarantined.">It can't pay anyone until you release it.</Banner>
        <Banner tone="amber" title="Mock mode: payments are simulated." />
        <div className="qm-gallery-grid qm-gallery-grid-wide">
          <div><Label>LoadingState</Label><LoadingState stats={3} rows={2} /></div>
          <div><Label>EmptyState</Label><EmptyState title="No payments yet." body="Every payment your agents make is listed here with its proof and the signatures above it." action={<a className="btn btn-primary" href="/try">Try a payment in the sandbox</a>} /></div>
          <div><Label>ErrorState</Label><ErrorState title="We couldn't load the ledger." onRetry={() => {}} /></div>
          <div>
            <Label>StaleNote · InlineError</Label>
            <StaleNote stale updatedAt={now - 12_000} error="Couldn't reach the server" />
            <InlineError>Couldn&apos;t approve: the request expired.</InlineError>
          </div>
        </div>
      </Block>

      <Block title="Base classes" sig=".btn .btn-primary .btn-secondary .btn-ghost .btn-icon .btn-danger .btn-danger-outline .btn-outline · .field .input · .dialog">
        <div className="qm-row-gap">
          <button type="button" className="btn btn-primary">Approve once</button>
          <button type="button" className="btn btn-secondary">Export CSV</button>
          <button type="button" className="btn btn-ghost">Growth</button>
          <button type="button" className="btn btn-secondary btn-icon" aria-label="Close">✕</button>
          <button type="button" className="btn btn-danger">■ Freeze everything</button>
          <button type="button" className="btn btn-danger-outline">▲ Quarantine</button>
          <button type="button" className="btn btn-outline">❄︎ Freeze</button>
          <button type="button" className="btn btn-primary" disabled>Disabled</button>
          <button type="button" className="btn btn-secondary" onClick={() => setDlg(true)}>Open a dialog</button>
        </div>
        <div className="qm-gallery-grid">
          <label className="field">
            <span className="field-label">Search</span>
            <input className="input" placeholder="Vendor, purpose or tx" />
          </label>
          <label className="field">
            <span className="field-label">Finality</span>
            <select className="input" defaultValue="All stages">
              {["All stages", "Signed", "Submitted", "Sequenced", "Batched to L1", "ZK-verified", "Failed"].map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Policy, in plain words</span>
            <textarea className="input" defaultValue="Give Research 0.05 tUSD8 for 24 hours, verified vendors only." />
            <span className="field-hint">The assistant proposes; you review and sign.</span>
          </label>
        </div>
        <ConfirmDialog
          open={dlg}
          title="Freeze Growth?"
          body="Growth and every budget below it stop immediately, in one transaction. You can unfreeze later."
          confirmLabel="Freeze"
          tone="accent"
          reason={{ required: true, placeholder: "e.g. Research hijacked by a prompt injection" }}
          onCancel={() => setDlg(false)}
          onConfirm={() => setDlg(false)}
        />
      </Block>
      <style>{GALLERY_CSS}</style>
    </ConsoleShell>
  );
}

const GALLERY_CSS = `
.qm-gallery-block{padding:8px 0 32px;border-bottom:1px solid var(--color-divider);display:flex;flex-direction:column;gap:16px;min-width:0}
.qm-gallery-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px 24px}
.qm-gallery-head h2{font-size:36px}
.qm-gallery-head code{font-size:12px;color:var(--color-neutral-700);overflow-wrap:anywhere}
.qm-gallery-note{font-size:13px;color:var(--color-neutral-700);max-width:70ch}
.qm-gallery-label{display:block;font-size:11px;color:var(--color-neutral-700);margin-bottom:6px}
.qm-gallery-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr));gap:16px;align-items:start}
.qm-gallery-grid-wide{grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr))}
.qm-gallery-cell{display:flex;flex-direction:column;min-width:0}
.qm-gallery-dl{display:grid;grid-template-columns:minmax(0,150px) minmax(0,1fr);gap:8px 12px;margin:12px 0 0;font-size:14px;align-items:center}
.qm-gallery-dl dt{color:var(--color-neutral-700);font-size:12px}
.qm-gallery-dl dd{margin:0;min-width:0}
.qm-refusal-compact{border:1px solid var(--color-divider);background:var(--color-surface);display:flex;flex-direction:column;gap:6px;padding:16px 18px}
`;
