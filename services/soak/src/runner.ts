/**
 * The soak runner: scripted agents (no LLM) paying one micro-priced x402 resource on a steady, jittered schedule.
 *
 * Each payment is the product's own path: the SDK's `payX402` (exact / erc7710) from the agent's delegated budget
 * (treasury → soak lead → agent → single-use leaf to the facilitator), with the agent's leaf signed inside the isolated
 * signer. Payment parameters come only from the vendor's typed PaymentRequired, checked against ERC-8004.
 *
 * Money safety:
 *   - hard stops at a maximum settled count, a maximum spend (payments in flight count as reserved), a maximum run
 *     time and a maximum number of errors; agents halt after repeated refusals (below the watchtower's threshold);
 *   - pauses while the relayer is low on gas, while the root's daily limit is nearly used, and after errors (backoff);
 *   - never pays twice: the SDK retries the *same* header while settlement is pending (the facilitator's ledger answers
 *     with the stored result), and any payment whose outcome is unknown is reconciled with the facilitator's
 *     `/settlements/erc7710:<leafHash>` before it counts, never re-sent with a new leaf.
 */
import { getAddress, isAddressEqual, type Address, type Hex, type TypedDataDefinition } from "viem";
import type { DelegateSigner, PayResult } from "@quartermaster/sdk";
import { delegationHash, type Delegation } from "@quartermaster/x402-aevum";
import type { SoakConfig } from "./config";
import { backoff, decide, nextDelay, periodWindow, type Decision, type Rng } from "./schedule";
import { computeStats, type SoakStats } from "./stats";
import { UNRESOLVED, type SoakStore } from "./store";
import type { RootFile } from "./root";

export interface AgentHandle {
  name: string;
  address: Address;
  signer: DelegateSigner;
  /** tree: [agent's link, root]; flat: [root] */
  chain: Delegation[];
  linkHash: Hex;
}

export type Payer = (agent: AgentHandle, url: string, o: { signer: DelegateSigner; signal: AbortSignal }) => Promise<PayResult>;

export type SettlementLookup =
  | { found: true; state: string; transaction: string | null; blockNumber: number | null; finality: string | null; errorMessage: string | null; amount: string | null; updatedAt: string | null }
  | { found: false; error?: string };

export interface FacilitatorPort {
  settlement(id: string): Promise<SettlementLookup>;
  health(): Promise<{ relayer: string; relayerGasWei: bigint } | undefined>;
}

export interface ChainPort {
  receipt(tx: Hex): Promise<{ gasUsed: bigint; effectiveGasPrice: bigint; blockNumber: bigint; status: string } | undefined>;
}

export interface RunnerDeps {
  cfg: SoakConfig;
  store: SoakStore;
  root: RootFile;
  agents: AgentHandle[];
  /** The roots' daily limit (ERC20PeriodTransfer terms, summed across flat roots), when they have one. */
  period?: { amount: bigint; periodSeconds: bigint; start: bigint };
  pay: Payer;
  facilitator: FacilitatorPort;
  chain: ChainPort;
  chainId: number;
  leadName: string;
  now?: () => number;
  rng?: Rng;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

export type RunnerState = "starting" | "running" | "paused" | "done" | "stopped";

interface AgentRuntime {
  h: AgentHandle;
  busy: boolean;
  refusalsInARow: number;
  halted?: string;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The SDK's DelegateSigner, recording the payment leaf's hash in the store before the signature goes back to the SDK. */
export function capturingSigner(inner: DelegateSigner, onLeaf: (hash: Hex) => void): DelegateSigner {
  return {
    address: inner.address,
    ...(inner.sign ? { sign: (a: { hash: Hex }) => inner.sign!(a) } : {}),
    async signTypedData(td: TypedDataDefinition) {
      const sig = await inner.signTypedData(td);
      if (td.primaryType === "Delegation") {
        const m = td.message as unknown as Parameters<typeof delegationHash>[0];
        if (m && isAddressEqual(getAddress(m.delegator), inner.address)) onLeaf(delegationHash(m));
      }
      return sig;
    },
  };
}

/** A plain-language outcome for a PayResult that isn't a success. */
export function classifyFailure(r: Exclude<PayResult, { ok: true }>, leafSigned: boolean): { state: "refused" | "failed" | "pending" | "unknown"; prelim?: "refused" | "failed" } {
  const body = (r.body ?? {}) as Record<string, unknown>;
  const pending = r.settlement?.status === "pending" || r.settlement?.errorReason === "settlement_pending" || body.status === "pending";
  if (r.stage === "policy") return { state: "refused" };
  // the facilitator's rate limiter (shared by every payer of this treasury, the judge sandbox included) is transient
  if (body.invalidReason === "rate_limited" || r.settlement?.errorReason === "rate_limited") return { state: "failed" };
  if (r.stage === "free") return { state: "failed" };
  if (pending) return { state: "pending", prelim: "failed" };
  // the facilitator's /verify said invalid, so the vendor never asked it to settle: a definitive refusal
  if (typeof body.invalidReason === "string" && !r.settlement) return { state: "refused" };
  // the facilitator's /settle answered and it wasn't pending: its ledger has the final word, and it said failed
  if (r.settlement && r.settlement.success === false) return { state: "failed" };
  return leafSigned ? { state: "unknown", prelim: "failed" } : { state: "failed" };
}

export class SoakRunner {
  private readonly agents: AgentRuntime[];
  private readonly now: () => number;
  private readonly rng: Rng;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly inflight = new Map<number, Promise<void>>();
  private readonly abort = new AbortController();
  private rr = 0;
  private launched = 0;
  private failuresInARow = 0;
  private backoffUntil?: number;
  private price: bigint;
  private relayerWei?: bigint;
  state: RunnerState = "starting";
  stateReason?: string;
  private loops: Promise<void>[] = [];

  constructor(private readonly d: RunnerDeps) {
    this.agents = d.agents.map((h) => ({ h, busy: false, refusalsInARow: 0 }));
    this.now = d.now ?? Date.now;
    this.rng = d.rng ?? Math.random;
    this.sleep = d.sleep ?? defaultSleep;
    const lastSettled = d.store.rows(this.run).filter((r) => r.state === "settled").at(-1);
    this.price = lastSettled?.amount ?? d.cfg.limits.maxPrice;
  }

  get run() {
    return this.d.root.hash;
  }

  private log(level: "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) {
    this.d.log?.(level, msg, extra);
  }

  private setState(s: RunnerState, reason?: string) {
    if (s !== this.state || reason !== this.stateReason) this.log(s === "stopped" ? "warn" : "info", `soak ${s}`, reason ? { reason } : undefined);
    this.state = s;
    this.stateReason = reason;
    this.d.store.setMeta(`state:${this.run}`, JSON.stringify({ state: s, reason: reason ?? null, at: this.now() }));
  }

  // ------------------------------------------------------------------------------------------------ decisions
  snapshot() {
    const rows = this.d.store.rows(this.run);
    const settled = rows.filter((r) => r.state === "settled");
    const unresolved = rows.filter((r) => UNRESOLVED.includes(r.state));
    const errors = rows.filter((r) => r.state === "failed" || r.state === "refused" || r.state === "abandoned").length;
    const spent = settled.reduce((a, r) => a + r.amount, 0n);
    const reserved = unresolved.reduce((a, r) => a + r.amount, 0n);
    let period;
    if (this.d.period) {
      const nowS = Math.floor(this.now() / 1000);
      const w = periodWindow(nowS, Number(this.d.period.start), Number(this.d.period.periodSeconds));
      const inWindow = settled.filter((r) => (r.endedAt ?? r.startedAt) >= w.startS * 1000).reduce((a, r) => a + r.amount, 0n);
      period = { amount: this.d.period.amount, used: inWindow + reserved, endsAtMs: w.endS * 1000 };
    }
    const withGas = settled.filter((r) => r.gasUsed !== null && r.gasPrice !== null);
    const knownWei = withGas.reduce((a, r) => a + r.gasUsed! * r.gasPrice!, 0n);
    const each = withGas.length ? knownWei / BigInt(withGas.length) : this.d.cfg.limits.gasEstimate * 1_000_000_000n;
    const gasWei = knownWei + each * BigInt(settled.length - withGas.length);
    return {
      nowMs: this.now(),
      firstAtMs: rows[0]?.startedAt,
      gasWei,
      gasPerPaymentWei: each,
      settled: settled.length,
      unresolved: unresolved.length,
      spent,
      reserved,
      price: this.price,
      errors,
      idleAgents: this.agents.filter((a) => !a.halted && !a.busy).length,
      liveAgents: this.agents.filter((a) => !a.halted).length,
      relayerWei: this.relayerWei,
      period,
      backoffUntilMs: this.backoffUntil,
    };
  }

  decide(): Decision {
    return decide(this.snapshot(), this.d.cfg.limits);
  }

  // ------------------------------------------------------------------------------------------------ one payment
  /** One attempt by the next idle agent. Resolves when the attempt has an outcome (final or handed to reconcile). */
  async payOnce(agent?: AgentRuntime): Promise<number | undefined> {
    const a = agent ?? this.pickAgent();
    if (!a) return undefined;
    a.busy = true;
    const started = this.now();
    const id = this.d.store.begin(this.run, a.h.name, "", this.price, started);
    const url = `${this.d.cfg.vendorsUrl}${this.d.cfg.resource}?symbol=QDAY&seq=${id}`;
    this.d.store.setUrl(id, url);
    let leaf: Hex | undefined;
    const signer = capturingSigner(a.h.signer, (h) => {
      leaf = h;
      this.d.store.setLeaf(id, h, this.now());
    });
    const timeout = AbortSignal.timeout(this.d.cfg.schedule.payTimeoutMs);
    try {
      const r = await this.d.pay(a.h, url, { signer, signal: AbortSignal.any([timeout, this.abort.signal]) });
      const ended = this.now();
      if (r.ok) {
        this.price = r.amount;
        this.d.store.finish(id, { state: "settled", amount: r.amount, tx: r.tx, settlementId: r.settlementId ?? (leaf ? `erc7710:${leaf}` : null), latencyMs: ended - started, endedAt: ended, stage: "settled", reason: null }, ended);
        this.onOutcome(a, "settled");
        this.log("info", "settled", { id, agent: a.h.name, tx: r.tx, ms: ended - started });
      } else {
        const c = classifyFailure(r, leaf !== undefined);
        const final = c.state === "refused" || c.state === "failed";
        this.d.store.finish(id, { state: c.state, prelim: c.prelim ?? null, stage: r.stage, reason: r.reason, endedAt: final ? ended : null, latencyMs: null }, ended);
        this.onOutcome(a, c.state, r.reason);
        this.log(c.state === "pending" ? "info" : "warn", c.state, { id, agent: a.h.name, stage: r.stage, reason: r.reason, status: r.status });
      }
    } catch (e) {
      const ended = this.now();
      const name = (e as { name?: string })?.name;
      const code = (e as { code?: string })?.code;
      let state: "refused" | "failed" | "unknown";
      let reason = errText(e);
      if (name === "SignerRefusal" && code !== "budget-unavailable") state = "refused";
      else if (leaf) {
        state = "unknown";
        reason = `${timeout.aborted ? "Timed out" : "Interrupted"} after signing (${reason}); reconciling with the facilitator.`;
      } else state = "failed";
      this.d.store.finish(id, { state, prelim: state === "unknown" ? "failed" : null, stage: name === "SignerRefusal" ? "signer" : "client", reason, code: code ?? null, endedAt: state === "unknown" ? null : ended }, ended);
      this.onOutcome(a, state, reason);
      this.log("warn", state, { id, agent: a.h.name, reason, code });
    } finally {
      a.busy = false;
    }
    return id;
  }

  private onOutcome(a: AgentRuntime, state: string, reason?: string) {
    if (state === "settled") {
      a.refusalsInARow = 0;
      this.failuresInARow = 0;
      this.backoffUntil = undefined;
      return;
    }
    if (state === "pending") return; // not an error: the facilitator is still confirming it
    if (state === "refused") {
      a.refusalsInARow += 1;
      if (a.refusalsInARow >= this.d.cfg.limits.maxRefusalsPerAgent) {
        a.halted = `Halted after ${a.refusalsInARow} refusals in a row; last: ${reason ?? "no reason"}`;
        this.log("error", "agent halted", { agent: a.h.name, reason: a.halted });
      }
    }
    this.failuresInARow += 1;
    const wait = backoff(this.failuresInARow, this.d.cfg.schedule.backoffBaseMs, this.d.cfg.schedule.backoffMaxMs);
    this.backoffUntil = this.now() + wait;
  }

  private pickAgent(): AgentRuntime | undefined {
    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[(this.rr + i) % this.agents.length]!;
      if (!a.halted && !a.busy) {
        this.rr = (this.rr + i + 1) % this.agents.length;
        return a;
      }
    }
    return undefined;
  }

  // ------------------------------------------------------------------------------------------------ background
  /** Settle the fate of payments whose outcome isn't known, from the facilitator's ledger. Never re-sends anything. */
  async reconcileOnce(): Promise<number> {
    let resolved = 0;
    for (const r of this.d.store.unresolved(this.run)) {
      if (r.state === "started" || r.state === "signed") continue; // in flight in this process
      if (!r.settlementId) {
        this.d.store.finish(r.id, { state: r.prelim ?? "failed", endedAt: this.now() }, this.now());
        resolved++;
        continue;
      }
      const s = await this.d.facilitator.settlement(r.settlementId).catch((e) => ({ found: false as const, error: errText(e) }));
      const now = this.now();
      if (s.found && s.state === "settled") {
        const amount = s.amount ? BigInt(s.amount) : r.amount;
        const ended = s.updatedAt ? Date.parse(s.updatedAt) : now;
        this.d.store.finish(r.id, { state: "settled", amount, tx: s.transaction, blockNumber: s.blockNumber, reconciled: true, endedAt: ended, latencyMs: ended - r.startedAt, reason: null }, now);
        if (s.finality) this.d.store.setFinality(r.id, s.finality, now);
        this.price = amount;
        this.failuresInARow = 0;
        resolved++;
        this.log("info", "reconciled: settled", { id: r.id, tx: s.transaction });
      } else if (s.found && s.state === "failed") {
        this.d.store.finish(r.id, { state: "failed", reconciled: true, endedAt: now, reason: s.errorMessage ?? r.reason }, now);
        resolved++;
        this.log("warn", "reconciled: failed", { id: r.id, reason: s.errorMessage });
      } else if (!s.found && !s.error && now - r.startedAt > this.d.cfg.loops.reconcileGraceMs) {
        // the facilitator never saw it: the single-use leaf can only be redeemed by the facilitator's relayer, so nothing moved
        this.d.store.finish(r.id, { state: r.prelim === "refused" ? "refused" : "abandoned", reconciled: true, endedAt: now, reason: `${r.reason ?? "Outcome unknown"} The facilitator has no record of it, so nothing was charged.` }, now);
        resolved++;
        this.log("warn", "reconciled: never reached the facilitator", { id: r.id });
      }
    }
    return resolved;
  }

  async receiptsOnce(limit = 25): Promise<number> {
    let n = 0;
    for (const r of this.d.store.needingReceipts(this.run, limit)) {
      const rc = await this.d.chain.receipt(r.tx as Hex).catch(() => undefined);
      if (!rc) continue;
      this.d.store.setReceipt(r.id, { gasUsed: rc.gasUsed, gasPrice: rc.effectiveGasPrice, blockNumber: Number(rc.blockNumber), status: rc.status }, this.now());
      n++;
    }
    return n;
  }

  async relayerOnce(): Promise<bigint | undefined> {
    const h = await this.d.facilitator.health().catch(() => undefined);
    if (!h) return undefined;
    this.relayerWei = h.relayerGasWei;
    this.d.store.addRelayerSample(this.now(), h.relayer, h.relayerGasWei);
    return h.relayerGasWei;
  }

  async finalityOnce(limit = 25, minAgeMs = 20 * 60_000): Promise<number> {
    let n = 0;
    for (const r of this.d.store.needingFinality(this.run, this.now() - minAgeMs, limit)) {
      const s = await this.d.facilitator.settlement(r.settlementId!).catch(() => ({ found: false as const }));
      if (s.found && s.finality) {
        this.d.store.setFinality(r.id, s.finality, this.now());
        n++;
      }
    }
    return n;
  }

  // ------------------------------------------------------------------------------------------------ main loop
  private async every(ms: number, fn: () => Promise<unknown>) {
    while (!this.abort.signal.aborted) {
      try {
        await fn();
      } catch (e) {
        this.log("warn", "background step failed", { err: errText(e) });
      }
      await this.sleep(ms, this.abort.signal);
    }
  }

  /** Runs until a final stop (or `close()`); background bookkeeping keeps going after a stop until `close()`. */
  async start(): Promise<void> {
    const { loops } = this.d.cfg;
    const rec = this.d.store.recoverAfterRestart(this.run, this.now());
    if (rec.failed || rec.toReconcile) this.log("info", "recovered after restart", rec);
    await this.relayerOnce();
    this.loops = [
      this.every(loops.reconcileMs, () => this.reconcileOnce()),
      this.every(loops.receiptsMs, () => this.receiptsOnce()),
      this.every(loops.relayerMs, () => this.relayerOnce()),
      this.every(loops.finalityMs, () => this.finalityOnce()),
    ];
    this.setState("running");
    while (!this.abort.signal.aborted) {
      const dcs = this.decide();
      if (dcs.action === "stop") {
        this.setState(dcs.done ? "done" : "stopped", dcs.reason);
        break;
      }
      if (dcs.action === "wait") {
        const busyOnly = dcs.reason.startsWith("Every agent is busy") || dcs.reason.includes("in flight");
        if (!busyOnly) this.setState("paused", dcs.reason);
        const cap = busyOnly ? 1_000 : this.d.cfg.schedule.pauseCheckMs;
        const until = dcs.untilMs !== undefined ? Math.max(0, dcs.untilMs - this.now()) : cap;
        await this.sleep(Math.min(cap, Math.max(until, 50)), this.abort.signal);
        if (!busyOnly && this.relayerWei !== undefined && this.relayerWei < this.d.cfg.limits.minRelayerWei) await this.relayerOnce();
        continue;
      }
      if (this.state !== "running") this.setState("running");
      const a = this.pickAgent();
      if (!a) continue;
      const p = this.payOnce(a).then(
        () => undefined,
        (e) => this.log("error", "payment crashed", { err: errText(e) }),
      );
      const k = ++this.launched;
      this.inflight.set(k, p);
      void p.finally(() => this.inflight.delete(k));
      await this.sleep(nextDelay(this.d.cfg.schedule.meanIntervalMs, this.d.cfg.schedule.jitter, this.rng), this.abort.signal);
    }
    // let payments in flight finish, then keep reconciling until nothing is unresolved
    await Promise.all(this.inflight.values());
    for (let i = 0; i < 1_000 && !this.abort.signal.aborted && this.d.store.unresolved(this.run).length; i++) {
      await this.sleep(loops.reconcileMs, this.abort.signal);
      await this.reconcileOnce().catch(() => 0);
    }
  }

  /** Stop scheduling, abort payments in flight (they're reconciled on the next start), stop the loops. */
  async close() {
    this.abort.abort();
    await Promise.allSettled([...this.inflight.values(), ...this.loops]);
  }

  stats(o: { samples?: number } = {}): SoakStats {
    return computeStats(
      {
        chainId: this.d.chainId,
        run: this.run,
        treasury: this.d.root.treasury,
        lead: this.d.root.mode === "tree" ? { name: this.d.leadName, address: this.d.root.lead ?? "" } : null,
        mode: this.d.root.mode,
        resourceUrl: `${this.d.cfg.vendorsUrl}${this.d.cfg.resource}`,
        state: this.state,
        stateReason: this.stateReason ?? this.agents.find((a) => a.halted)?.halted,
      },
      this.d.store.rows(this.run),
      this.d.store.links(this.run),
      this.d.store.relayerSamples(),
      { now: this.now(), samples: o.samples },
    );
  }

  agentStatus() {
    return this.agents.map((a) => ({ name: a.h.name, address: a.h.address, busy: a.busy, halted: a.halted ?? null }));
  }
}
