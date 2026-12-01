"use client";
/**
 * Alerts and kill switches (Console Lookout, "Alerts and kill switches"): freeze a branch, quarantine an agent or freeze
 * the whole treasury (one guardian transaction each), the stops in effect with their undo (one treasury UserOp each,
 * for demo resets), and the lookout feed.
 */
import Link from "next/link";
import { useMemo, useState } from "react";
import type { KillRequest, ResetRequest, TreeNode } from "@quartermaster/api";
import {
  AlertRow,
  CONSOLE_EMPTY,
  CONSOLE_ERROR,
  EmptyState,
  ErrorState,
  KillCard,
  KillSwitchButton,
  LoadingState,
  PageHeader,
  Section,
  StaleNote,
  UndoStopButton,
} from "@/components/qm";
import { sameReset, useAdminToken, useAlerts, useKill, useOrg, useReset, useScreenPreview, useTree } from "@/hooks";
import { shortAddress, shortHash } from "@/lib/format";

interface Stop {
  key: string;
  req: ResetRequest;
  what: string;
  why: string | null;
  label: string;
  title: string;
  body: string;
}

/** The guardian stops in effect, from the tree's breaker info (one row per tripped link, quarantined agent, realm). */
function stopsOf(nodes: readonly TreeNode[]): Stop[] {
  const byId = new Map(nodes.map((n) => [n.id.toLowerCase(), n]));
  const out = new Map<string, Stop>();
  for (const n of nodes) {
    const b = n.breaker;
    if (!b) continue;
    if (b.code === 1 && !out.has("realm"))
      out.set("realm", { key: "realm", req: { action: "resetRealm" }, what: "The whole treasury is frozen", why: n.statusReason, label: "Unfreeze the treasury", title: "Unfreeze the whole treasury?", body: "Every budget that isn't stopped some other way can pay again. One treasury transaction, signed by the CFO." });
    if (b.code === 2 && !out.has(`link:${b.link.toLowerCase()}`)) {
      const top = byId.get(b.link.toLowerCase());
      const name = top?.delegateLabel ?? `Branch ${shortHash(b.link)}`;
      out.set(`link:${b.link.toLowerCase()}`, { key: `link:${b.link}`, req: { action: "resetDelegation", delegationHash: b.link as `0x${string}` }, what: `${name} branch is frozen`, why: top?.statusReason ?? n.statusReason, label: `Unfreeze ${name}`, title: `Unfreeze ${name}?`, body: `${name} and the budgets below it can pay again, within their rules. One treasury transaction, signed by the CFO.` });
    }
    if ((b.code === 3 || b.code === 4) && b.agent && !out.has(`agent:${b.agent.toLowerCase()}`)) {
      const name = b.code === 4 ? n.delegateLabel : n.delegatorLabel;
      out.set(`agent:${b.agent.toLowerCase()}`, { key: `agent:${b.agent}`, req: { action: "releaseAgent", agent: b.agent as `0x${string}` }, what: `${name} is quarantined`, why: n.statusReason, label: `Release ${name}`, title: `Release ${name}?`, body: `${name} can pay again in every chain it's in, within each budget's rules. One treasury transaction, signed by the CFO.` });
    }
  }
  return [...out.values()];
}

export default function AlertsPage() {
  const preview = useScreenPreview();
  const a = useAlerts();
  const t = useTree();
  const { org } = useOrg();
  const kill = useKill();
  const reset = useReset();
  const { token } = useAdminToken();

  const branches = useMemo(() => {
    const list = t.nodes.filter((n) => (n.kind === "root" || n.kind === "grant") && n.status === "active");
    const dup = (l: string) => list.filter((x) => x.delegateLabel === l).length > 1;
    return list.map((n) => ({ value: n.id, label: dup(n.delegateLabel) ? `${n.delegateLabel} · ${shortHash(n.id)}` : n.delegateLabel }));
  }, [t.nodes]);
  const agents = useMemo(() => {
    const seen = new Map<string, string>();
    for (const n of t.nodes) if (n.kind !== "leaf" && n.status !== "quarantined" && !seen.has(n.delegate.toLowerCase())) seen.set(n.delegate.toLowerCase(), n.delegateLabel);
    for (const ag of org?.agents ?? []) if (/agent/i.test(ag.role) && !/vendor/i.test(ag.role) && !seen.has(ag.address.toLowerCase())) seen.set(ag.address.toLowerCase(), ag.name);
    return [...seen.entries()].map(([value, label]) => ({ value, label }));
  }, [t.nodes, org]);
  const [branchSel, setBranch] = useState<string>("");
  const [agentSel, setAgent] = useState<string>("");
  const branch = branches.find((b) => b.value === branchSel) ?? branches[0];
  const agent = agents.find((x) => x.value === agentSel) ?? agents[0];
  const stops = stopsOf(t.nodes);
  const watching = t.nodes.filter((n) => n.status === "active").length;

  const killState = (k: KillRequest) => {
    const p = kill.pending;
    const same = p && p.action === k.action && (p.action !== "tripDelegation" || (k.action === "tripDelegation" && p.delegationHash === k.delegationHash)) && (p.action !== "quarantineAgent" || (k.action === "quarantineAgent" && p.agent.toLowerCase() === k.agent.toLowerCase()));
    return same ? { status: kill.status, result: kill.result, error: kill.error } : {};
  };
  const freezeReq: KillRequest | null = branch ? { action: "tripDelegation", delegationHash: branch.value as `0x${string}`, reason: "" } : null;
  const quarantineReq: KillRequest | null = agent ? { action: "quarantineAgent", agent: agent.value as `0x${string}`, reason: "" } : null;
  const realmReq: KillRequest = { action: "tripRealm", reason: "" };

  const loading = preview === "loading" || (a.loading && !a.data);
  const failed = preview === "error" || (!loading && !a.data && Boolean(a.error));
  const empty = preview === "empty" || (!loading && !failed && a.data !== undefined && a.alerts.length === 0);

  return (
    <>
      <PageHeader kicker="CONSOLE" title="Alerts and kill switches" />
      {(preview === "stale" || a.stale || t.stale) && !loading && <StaleNote stale updatedAt={a.updatedAt ?? t.updatedAt ?? Date.now()} error={a.error ?? t.error} />}
      {!token && (
        <p className="qm-screen-note">
          Kill switches and undo for the demo org need its admin token. <Link href="/console/redteam">Set it on the Red-team lab page</Link>
        </p>
      )}

      <section aria-label="Kill switches" className="qm-kills">
        <KillCard scope="branch" title="Freeze a branch" body="Stops a budget and every budget below it. Payments already settled stay settled.">
          <label className="field">
            <span className="field-label">Branch</span>
            <select className="input" value={branch?.value ?? ""} onChange={(e) => setBranch(e.target.value)} disabled={!branches.length}>
              {branches.length ? branches.map((b) => <option key={b.value} value={b.value}>{b.label}</option>) : <option value="">No active budgets</option>}
            </select>
          </label>
          {freezeReq && branch ? (
            <KillSwitchButton key={branch.value} scope="branch" target={branch.label} onConfirm={(reason) => kill.send({ ...freezeReq, reason }, { node: branch.label })} {...killState(freezeReq)} />
          ) : (
            <KillSwitchButton scope="branch" target="a branch" onConfirm={() => undefined} disabled />
          )}
        </KillCard>
        <KillCard scope="agent" title="Quarantine an agent" body="Blocks one agent from paying anyone while you investigate. Every chain it is in is refused.">
          <label className="field">
            <span className="field-label">Agent</span>
            <select className="input" value={agent?.value ?? ""} onChange={(e) => setAgent(e.target.value)} disabled={!agents.length}>
              {agents.length ? agents.map((x) => <option key={x.value} value={x.value}>{x.label === x.value ? shortAddress(x.value) : x.label}</option>) : <option value="">No agents</option>}
            </select>
          </label>
          {quarantineReq && agent ? (
            <KillSwitchButton key={agent.value} scope="agent" target={agent.label === agent.value ? shortAddress(agent.value) : agent.label} onConfirm={(reason) => kill.send({ ...quarantineReq, reason }, { agent: agent.label })} {...killState(quarantineReq)} />
          ) : (
            <KillSwitchButton scope="agent" target="an agent" onConfirm={() => undefined} disabled />
          )}
        </KillCard>
        <KillCard scope="treasury" title="Freeze the whole treasury" body="Stops every agent at once. Use it when you're unsure what is compromised.">
          <KillSwitchButton scope="treasury" onConfirm={(reason) => kill.send({ ...realmReq, reason })} {...killState(realmReq)} />
        </KillCard>
      </section>

      <Section title="Stops in effect" level={2} id="stops" action={<span className="qm-muted-sm">Undo is a demo reset: one treasury transaction, signed by the CFO</span>}>
        {t.loading && !t.data ? (
          <p className="qm-empty-line">Reading the breaker from the chain…</p>
        ) : stops.length ? (
          <ul className="qm-stops">
            {stops.map((s) => (
              <li key={s.key} className="qm-stop">
                <span className="qm-stop-text">
                  <strong>
                    <span aria-hidden="true">{s.req.action === "releaseAgent" ? "▲ " : "❄︎ "}</span>
                    {s.what}
                  </strong>
                  {s.why && <span className="qm-muted-sm">{s.why}</span>}
                </span>
                <UndoStopButton label={s.label} title={s.title} body={s.body} onConfirm={() => reset.send(s.req)} {...(sameReset(reset.pending, s.req) ? { status: reset.status, result: reset.result, error: reset.error } : {})} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="qm-empty-line">Nothing is frozen or quarantined.</p>
        )}
      </Section>

      <Section
        title="Lookout feed"
        level={2}
        id="feed"
        action={
          <span className="qm-watch">
            <span className="qm-watch-dot" aria-hidden="true" />
            Watching {watching} budget{watching === 1 ? "" : "s"}
          </span>
        }
      >
        {loading ? (
          <LoadingState rows={4} label="Reading the lookout feed…" />
        ) : failed ? (
          <ErrorState title={CONSOLE_ERROR.alerts} onRetry={() => void a.refresh()} extra={a.error ? <span className="qm-muted-sm">{a.error}</span> : undefined} />
        ) : empty ? (
          <EmptyState
            title={CONSOLE_EMPTY.alerts.title}
            body={CONSOLE_EMPTY.alerts.body}
            action={
              <Link className="btn btn-primary" href={CONSOLE_EMPTY.alerts.href}>
                {CONSOLE_EMPTY.alerts.cta}
              </Link>
            }
          />
        ) : (
          a.alerts.map((al) => <AlertRow key={al.id} alert={al} showDate />)
        )}
      </Section>
    </>
  );
}
