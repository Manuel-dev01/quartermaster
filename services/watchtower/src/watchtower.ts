/**
 * Ingest → record → rule → guardian transaction → alert (log + signed webhook).
 *
 * Only denials count (`kind: "denied"`); errors are recorded for the log. A subject without a realm falls back to the
 * configured default realm. Actions only run in configured realms (when set) and only when this guardian has been
 * appointed by that realm; otherwise the alert says why nothing was sent.
 */
import { randomUUID } from "node:crypto";
import { getAddress, isAddressEqual, type Address, type Hex } from "viem";
import type { Deployment, FinalityProvider } from "@quartermaster/x402-aevum";
import { sendWebhook, type Alert, type AlertStore, type WebhookOptions } from "./alerts";
import { normalise, type DenialEvent } from "./events";
import { followFinality, type Guardian } from "./guardian";
import { DenialWindow, subjectKey, type RuleConfig, type Subject, type Trigger } from "./rules";

export interface WatchtowerOptions {
  store: AlertStore;
  rule: RuleConfig;
  /** Absent: alert-only mode (no transactions). */
  guardian?: Guardian;
  /** Treasuries the watchtower may act in. Empty: any realm that appointed this guardian. */
  realms?: Address[];
  defaultRealm?: Address;
  /** "auto": quarantine the agent when known, else trip the delegation. */
  action?: "auto" | "trip-delegation";
  dep?: Pick<Deployment, "CircuitBreakerEnforcer">;
  webhook?: WebhookOptions;
  explorerTx?: string;
  finality?: FinalityProvider;
  finalityIntervalMs?: number;
  now?: () => number;
  log?: (e: { level: string; msg: string; [k: string]: unknown }) => void;
}

export type IngestResult = { ok: true; event: DenialEvent; counted: boolean; count?: number; alert?: Alert } | { ok: false; error: string };

export class Watchtower {
  readonly window: DenialWindow;
  private inflight = new Set<Promise<unknown>>();
  private reasons = new Map<string, { reason: string; source: string }[]>();
  private names = new Map<string, string>();
  constructor(readonly o: WatchtowerOptions) {
    this.window = new DenialWindow(o.rule, o.now ?? Date.now);
  }

  private log(level: string, msg: string, extra: Record<string, unknown> = {}) {
    this.o.log?.({ level, msg, ...extra });
  }

  /** Resolves when every guardian transaction and webhook started so far has finished. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }
  private track<T>(p: Promise<T>): Promise<T> {
    this.inflight.add(p);
    p.finally(() => this.inflight.delete(p)).catch(() => {});
    return p;
  }

  async ingest(raw: unknown): Promise<IngestResult> {
    const n = normalise(raw, { dep: this.o.dep });
    if (!n.ok) return n;
    const e = n.event;
    this.o.store.addEvent(e);
    if (e.kind !== "denied") {
      this.log("info", "error event recorded (not counted)", { source: e.source, agent: e.agent, reason: e.reason });
      return { ok: true, event: e, counted: false };
    }
    const realm = e.realm ?? this.o.defaultRealm;
    if (!realm) {
      this.log("warn", "denial without a realm and no default realm; recorded only", { agent: e.agent });
      return { ok: true, event: e, counted: false };
    }
    const subject: Subject =
      e.agent && this.o.action !== "trip-delegation"
        ? { type: "agent", realm, agent: e.agent }
        : e.delegationHash
          ? { type: "delegation", realm, delegationHash: e.delegationHash }
          : { type: "agent", realm, agent: e.agent! };
    const k = subjectKey(subject);
    const rs = [...(this.reasons.get(k) ?? []), { reason: e.reason, source: e.source }].slice(-5);
    this.reasons.set(k, rs);
    if (e.agentName && e.agent) this.names.set(e.agent.toLowerCase(), e.agentName);
    const trigger = this.window.record(subject);
    const count = this.window.count(subject);
    this.log("info", "denial", { source: e.source, agent: e.agent, realm, count, threshold: this.o.rule.threshold, reason: e.reason });
    if (!trigger) return { ok: true, event: e, counted: true, count };
    const alert = this.raise(trigger, e);
    return { ok: true, event: e, counted: true, count, alert };
  }

  private raise(t: Trigger, e: DenialEvent): Alert {
    const s = t.subject;
    const now = new Date().toISOString();
    const windowSeconds = Math.round(this.o.rule.windowMs / 1000);
    const rs = this.reasons.get(subjectKey(s)) ?? [];
    const who =
      s.type === "agent"
        ? `Agent ${this.names.get(s.agent.toLowerCase()) ? `"${this.names.get(s.agent.toLowerCase())}" ` : ""}(${s.agent})`
        : `Delegation ${s.delegationHash.slice(0, 10)}…`;
    const action = s.type === "agent" ? "quarantineAgent" : "tripDelegation";
    const alert: Alert = {
      id: `alrt_${randomUUID()}`,
      createdAt: now,
      updatedAt: now,
      realm: s.realm,
      agent: s.type === "agent" ? s.agent : e.agent,
      agentName: s.type === "agent" ? this.names.get(s.agent.toLowerCase()) : e.agentName,
      delegationHash: s.type === "delegation" ? s.delegationHash : e.delegationHash,
      action,
      message: `${who} had ${t.count} denied attempts in ${windowSeconds} s (threshold ${this.o.rule.threshold}). Last: ${e.reason}`,
      trigger: { count: t.count, threshold: this.o.rule.threshold, windowSeconds, reasons: rs.map((r) => r.reason), sources: [...new Set(rs.map((r) => r.source))] },
      status: "pending",
    };
    const realms = this.o.realms ?? [];
    if (realms.length && !realms.some((r) => isAddressEqual(r, s.realm))) {
      alert.status = "skipped";
      alert.action = "none";
      alert.error = `Treasury ${s.realm} isn't one this watchtower guards, so no transaction was sent.`;
    } else if (!this.o.guardian) {
      alert.status = "skipped";
      alert.action = "none";
      alert.error = "No guardian key is configured (alert-only mode), so no transaction was sent.";
    }
    this.o.store.putAlert(alert);
    this.log("warn", "ALERT", { alert: alert.id, message: alert.message, status: alert.status, error: alert.error });
    this.notify("watchtower.alert", alert);
    if (alert.status === "pending") this.track(this.act(alert, t, e));
    return alert;
  }

  private update(alert: Alert, patch: Partial<Alert>) {
    Object.assign(alert, patch, { updatedAt: new Date().toISOString() });
    this.o.store.putAlert(alert);
  }

  private notify(event: "watchtower.alert" | "watchtower.alert_updated", alert: Alert) {
    if (this.o.webhook) this.track(sendWebhook(this.o.webhook, event, { ...alert }));
  }

  private async act(alert: Alert, t: Trigger, e: DenialEvent) {
    const g = this.o.guardian!;
    const reason = `watchtower: ${t.count} denied attempts in ${Math.round(this.o.rule.windowMs / 1000)}s; last: ${e.reason}`;
    const r = await g.stop(t.subject, reason, (stage, txHash) => {
      this.update(alert, { status: stage, txHash, explorer: this.o.explorerTx ? `${this.o.explorerTx}${txHash}` : undefined });
      this.log("info", `guardian tx ${stage}`, { alert: alert.id, txHash });
    });
    if (r.status === "sequenced") {
      this.update(alert, { status: "sequenced", txHash: r.txHash, blockNumber: r.blockNumber.toString(), explorer: this.o.explorerTx ? `${this.o.explorerTx}${r.txHash}` : undefined });
      this.log("warn", `${r.action} sent`, { alert: alert.id, txHash: r.txHash, gasUsed: r.gasUsed.toString() });
      this.notify("watchtower.alert_updated", alert);
      if (this.o.finality) {
        // a long poll; not tracked by idle()
        followFinality(this.o.finality, r.blockNumber, { intervalMs: this.o.finalityIntervalMs })
          .then((f) => {
            if (f === "verified") {
              this.update(alert, { status: "verified" });
              this.notify("watchtower.alert_updated", alert);
            }
          })
          .catch(() => {});
      }
    } else if (r.status === "already") {
      this.update(alert, { status: "already", error: r.detail });
      this.notify("watchtower.alert_updated", alert);
    } else {
      // let the next denial retry
      this.window.untrip(t.subject);
      this.update(alert, { status: "failed", error: r.error, txHash: r.txHash });
      this.log("error", "guardian action failed", { alert: alert.id, error: r.error });
      this.notify("watchtower.alert_updated", alert);
    }
  }

  // ---------------------------------------------------------------- chain state (from the indexer)

  /** Apply BreakerRegistry events seen on chain: someone else's quarantine counts as handled; a release resets. */
  applyChainEvent(ev: { kind: string; realm: string; agent?: string | null; delegationHash?: string | null; txHash: string; by?: string | null; reason?: string | null }) {
    const realm = getAddress(ev.realm);
    const subj: Subject | undefined =
      ev.agent && /Agent/.test(ev.kind)
        ? { type: "agent", realm, agent: getAddress(ev.agent) }
        : ev.delegationHash && /Delegation/.test(ev.kind)
          ? { type: "delegation", realm, delegationHash: ev.delegationHash.toLowerCase() as Hex }
          : undefined;
    if (!subj) return;
    if (ev.kind === "AgentReleased" || ev.kind === "DelegationReset") {
      this.window.reset(subj);
      this.log("info", "breaker reset on chain; counting again", { kind: ev.kind, realm });
      return;
    }
    if (ev.kind !== "AgentQuarantined" && ev.kind !== "DelegationTripped") return;
    const ours = this.o.store.alerts({ realm, limit: 1000 }).some((a) => a.txHash?.toLowerCase() === ev.txHash.toLowerCase());
    this.window.markTripped(subj);
    if (ours) return;
    const now = new Date().toISOString();
    const alert: Alert = {
      id: `alrt_${randomUUID()}`,
      createdAt: now,
      updatedAt: now,
      realm,
      agent: subj.type === "agent" ? subj.agent : undefined,
      delegationHash: subj.type === "delegation" ? subj.delegationHash : undefined,
      action: subj.type === "agent" ? "quarantineAgent" : "tripDelegation",
      message: `${ev.kind} on chain by ${ev.by ?? "unknown"}${ev.reason ? `: ${ev.reason}` : ""}`,
      status: "observed",
      txHash: ev.txHash as Hex,
      explorer: this.o.explorerTx ? `${this.o.explorerTx}${ev.txHash}` : undefined,
    };
    this.o.store.putAlert(alert);
    this.notify("watchtower.alert", alert);
  }
}

/** Poll the indexer's /breaker feed (BreakerRegistry events) from a stored cursor. */
export async function pollIndexerOnce(w: Watchtower, indexerUrl: string, f: typeof fetch = fetch): Promise<number> {
  const store = w.o.store;
  const from = Number(store.getMeta("indexer.fromBlock") ?? 0);
  const seen = new Set<string>(JSON.parse(store.getMeta("indexer.seenAtBlock") ?? "[]") as string[]);
  const res = await f(`${indexerUrl.replace(/\/$/, "")}/breaker?fromBlock=${from}&limit=500`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`indexer answered HTTP ${res.status}`);
  const { items } = (await res.json()) as { items: { txHash: string; logIndex: number; blockNumber: number; kind: string; realm: string; agent?: string; delegationHash?: string; by?: string; reason?: string }[] };
  let n = 0;
  let maxBlock = from;
  let atMax = new Set<string>(seen);
  for (const it of items) {
    const id = `${it.txHash}:${it.logIndex}`;
    if (it.blockNumber === from && seen.has(id)) continue;
    w.applyChainEvent(it);
    n++;
    if (it.blockNumber > maxBlock) {
      maxBlock = it.blockNumber;
      atMax = new Set();
    }
    if (it.blockNumber === maxBlock) atMax.add(id);
  }
  store.setMeta("indexer.fromBlock", String(maxBlock));
  store.setMeta("indexer.seenAtBlock", JSON.stringify([...atMax]));
  return n;
}
