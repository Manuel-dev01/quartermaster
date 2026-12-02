/**
 * The judge sandbox as a framework-free state machine (useSandbox wraps it; dev/g4-timing drives it in a browser).
 *
 *   idle ─start()→ creating-key → requesting-session → loading-vendors → ready
 *   ready ─pay()→ paying → paid | payment-failed        (pay() again from paid / payment-failed)
 *   any   → expired (session past expiresAt)  · error (plain-language `error`) ─reset()→ idle
 *
 * Break-it attempts run from paid / payment-failed / ready and never change `phase`; each has its own status:
 *   idle → running → refused (expected) | accepted (a bug) | error | needs-payment (replay before any payment)
 *
 * The session key is generated in the browser (viem generatePrivateKey) and kept in sessionStorage only, so it is
 * gone when the tab closes. It never leaves the browser; the gateway sees only its address.
 */
import type { FinalityStage, Org, SandboxSession, Vendor } from "@quartermaster/api";
import { describeDelegation, type QmContext } from "@quartermaster/sdk/browser";
import { parseDeployment } from "@quartermaster/x402-aevum/browser";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GatewayError, type GatewayClient } from "./api";
import { STORAGE } from "./config";
import { formatTusd, plainError, stageIndex } from "./format";
import { createLiveRail, createSimulatedRail, parseDelegation, type Layer, type SandboxRail } from "./rails";
import { createTransport, type Transport } from "./transport";

export type SandboxPhase = "idle" | "creating-key" | "requesting-session" | "loading-vendors" | "ready" | "paying" | "paid" | "payment-failed" | "expired" | "error";

export interface LadderStep {
  stage: FinalityStage;
  /** ms since epoch */
  at: number;
  note?: string;
}

export interface PaymentRun {
  id: number;
  vendorKey: string;
  vendorName: string;
  /** Atomic tUSD8. */
  amount: string;
  status: "running" | "settled" | "failed";
  /** Furthest stage reached (or "failed"). */
  stage: FinalityStage;
  ladder: LadderStep[];
  tx: string | null;
  explorerUrl: string | null;
  settlementId: string | null;
  /** Plain-language refusal when status is failed. */
  reason: string | null;
  layer: Layer | null;
  /** What the vendor delivered (JSON), on success. Untrusted content: render as text only. */
  delivered: unknown;
  startedAt: number;
  sequencedAt: number | null;
  verifiedAt: number | null;
  /** Set when the chain doesn't report ZK finality (a local fork). */
  finalityNote: string | null;
}

export type AttackKind = "unverified-payee" | "over-cap" | "replay";
export interface AttackRun {
  kind: AttackKind;
  title: string;
  /** What the judge is trying, in one sentence. */
  attempt: string;
  status: "idle" | "running" | "refused" | "accepted" | "error" | "needs-payment";
  reason: string | null;
  layer: Layer | null;
  /** Enforcer or x402 error code, when there is one (e.g. VerifiedPayeeEnforcer:payee-not-verified). */
  code: string | null;
  at: number | null;
  ms: number | null;
}

export interface SandboxTiming {
  /** start() was called (the "Try it" click). */
  startedAt: number | null;
  keyAt: number | null;
  sessionAt: number | null;
  vendorsAt: number | null;
  firstSignedAt: number | null;
  /** First payment in a block: the G4 finish line. */
  firstSequencedAt: number | null;
  firstVerifiedAt: number | null;
  /** startedAt → firstSequencedAt. */
  clickToSettledMs: number | null;
  /** Navigation start of this page load (landing) → firstSequencedAt. */
  pageToSettledMs: number | null;
}

export interface SandboxState {
  phase: SandboxPhase;
  /** "live" pays a real vendor; "simulated" is mock mode. */
  mode: "live" | "simulated";
  error: string | null;
  address: string | null;
  session: SandboxSession | null;
  /** The session's limits in plain English. */
  limits: string[];
  vendors: Vendor[];
  selectedVendor: string | null;
  /** The latest payment; `payments` has them all, newest first. */
  payment: PaymentRun | null;
  payments: PaymentRun[];
  /** Atomic tUSD8 spent this session (sum of settled payments). */
  spent: string;
  /** Atomic tUSD8 left (cap − spent), or the gateway's figure. */
  remaining: string | null;
  attacks: Record<AttackKind, AttackRun>;
  /** How the browser reached the vendors. */
  transport: "direct" | "proxy" | null;
  timing: SandboxTiming;
}

export interface SandboxDeps {
  gateway: GatewayClient;
  /** Defaults to sessionStorage (absent on the server). */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  transport?: Transport;
  now?: () => number;
  /** Finality polling (ms). */
  pollMs?: number;
  /** Give up waiting for ZK verification after this long (ms). */
  finalityTimeoutMs?: number;
  /** Navigation start, for pageToSettledMs. Defaults to performance.timeOrigin. */
  pageStart?: number;
}

const ATTACKS: Record<AttackKind, Pick<AttackRun, "title" | "attempt">> = {
  "unverified-payee": { title: "Pay an unverified vendor", attempt: "Pay ShadyData, a vendor that isn't in the ERC-8004 verified set." },
  "over-cap": { title: "Spend more than the cap", attempt: "Sign a payment larger than your whole session budget and submit it." },
  replay: { title: "Replay a payment", attempt: "Send your last payment's signed header again to get a second delivery for free." },
};

const freshAttacks = (): Record<AttackKind, AttackRun> =>
  Object.fromEntries(
    (Object.keys(ATTACKS) as AttackKind[]).map((k) => [k, { kind: k, ...ATTACKS[k], status: "idle", reason: null, layer: null, code: null, at: null, ms: null }]),
  ) as Record<AttackKind, AttackRun>;

const freshTiming = (): SandboxTiming => ({ startedAt: null, keyAt: null, sessionAt: null, vendorsAt: null, firstSignedAt: null, firstSequencedAt: null, firstVerifiedAt: null, clickToSettledMs: null, pageToSettledMs: null });

interface Stored {
  privateKey: `0x${string}`;
  address: string;
  createdAt: number;
}

export class SandboxController {
  private state: SandboxState;
  private listeners = new Set<() => void>();
  private rail: SandboxRail | null = null;
  private org: Org | null = null;
  private key: Stored | null = null;
  private seq = 0;
  /** Bumped by reset(): async work started before a reset checks it and stops quietly. */
  private gen = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly d: Required<Pick<SandboxDeps, "pollMs" | "finalityTimeoutMs">> & SandboxDeps;

  constructor(deps: SandboxDeps) {
    this.d = { pollMs: 3_000, finalityTimeoutMs: 180_000, ...deps };
    this.state = this.initial();
  }

  private initial(): SandboxState {
    return {
      phase: "idle",
      mode: this.d.gateway.mock ? "simulated" : "live",
      error: null,
      address: null,
      session: null,
      limits: [],
      vendors: [],
      selectedVendor: null,
      payment: null,
      payments: [],
      spent: "0",
      remaining: null,
      attacks: freshAttacks(),
      transport: null,
      timing: freshTiming(),
    };
  }

  // ---- store protocol (useSyncExternalStore)
  getState = (): SandboxState => this.state;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private set(patch: Partial<SandboxState> | ((s: SandboxState) => Partial<SandboxState>)) {
    const p = typeof patch === "function" ? patch(this.state) : patch;
    this.state = { ...this.state, ...p };
    for (const l of this.listeners) l();
  }
  private now() {
    return (this.d.now ?? Date.now)();
  }
  private storage() {
    if (this.d.storage !== undefined) return this.d.storage;
    try {
      return globalThis.sessionStorage ?? null;
    } catch {
      return null;
    }
  }

  /** Stop timers (component unmount). */
  dispose() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /** Resume a session from this tab's sessionStorage, if it hasn't expired. Returns true if resumed. */
  async restore(): Promise<boolean> {
    if (this.state.phase !== "idle") return false;
    let saved: Stored | null = null;
    try {
      const raw = this.storage()?.getItem(STORAGE.sandbox);
      saved = raw ? (JSON.parse(raw) as Stored) : null;
    } catch {
      saved = null;
    }
    if (!saved?.privateKey) return false;
    const gen = this.gen;
    this.key = saved;
    this.set({ address: saved.address, phase: "requesting-session" });
    try {
      const session = await this.d.gateway.getSandboxSession(saved.address);
      if (gen !== this.gen) return false;
      if (session.expiresAt * 1000 <= this.now()) {
        this.set({ phase: "expired", session, error: "Your sandbox session has expired. Start a new one." });
        return false;
      }
      await this.afterSession(session, gen);
      return gen === this.gen;
    } catch (e) {
      if (gen !== this.gen) return false;
      // Only a gateway that no longer knows this key means the session is gone. A network blip, a 429 or a 5xx keeps
      // the key, so reloading the page resumes the same session and its budget.
      if (e instanceof GatewayError && (e.status === 404 || e.status === 410)) {
        this.forget();
        this.set({ ...this.initial() });
      } else {
        this.set({ phase: "error", error: `Couldn't resume your sandbox session: ${plainError(e)} Reload the page to try again; your session is kept.` });
      }
      return false;
    }
  }

  /** "Try it": make a key, get a capped session, load the vendors. */
  async start(): Promise<void> {
    if (!["idle", "expired", "error"].includes(this.state.phase)) return;
    const t0 = this.now();
    const gen = this.gen;
    this.set({ ...this.initial(), phase: "creating-key", timing: { ...freshTiming(), startedAt: t0 } });
    try {
      const privateKey = generatePrivateKey();
      const address = privateKeyToAccount(privateKey).address;
      this.key = { privateKey, address, createdAt: t0 };
      try {
        this.storage()?.setItem(STORAGE.sandbox, JSON.stringify(this.key));
      } catch {
        // storage blocked: the key lives in memory for this page only
      }
      this.set((s) => ({ address, phase: "requesting-session", timing: { ...s.timing, keyAt: this.now() } }));
      const session = await this.d.gateway.createSandboxSession({ address });
      if (gen !== this.gen) return;
      this.set((s) => ({ timing: { ...s.timing, sessionAt: this.now() } }));
      await this.afterSession(session, gen);
    } catch (e) {
      if (gen !== this.gen) return; // "Start over" was pressed while this was loading
      this.set({ phase: "error", error: `Couldn't start the sandbox: ${plainError(e)}` });
    }
  }

  private async afterSession(session: SandboxSession, gen = this.gen) {
    const remaining = session.remaining ?? session.cap;
    const spent = BigInt(session.cap) > BigInt(remaining) ? (BigInt(session.cap) - BigInt(remaining)).toString() : "0";
    this.set({ session, phase: "loading-vendors", remaining, spent });
    const [org, vendors] = await Promise.all([this.d.gateway.org(), this.d.gateway.vendors()]);
    if (gen !== this.gen || !this.key) return;
    this.org = org;
    const account = privateKeyToAccount(this.key!.privateKey);
    this.rail = this.d.gateway.mock
      ? createSimulatedRail({ explorer: org.explorer })
      : createLiveRail({ session, org, account, transport: this.d.transport ?? createTransport() });
    const firstVerified = vendors.find((v) => v.verified) ?? null;
    this.set((s) => ({
      vendors,
      limits: limitsOf(session, org),
      selectedVendor: s.selectedVendor ?? firstVerified?.key ?? null,
      phase: "ready",
      timing: { ...s.timing, vendorsAt: this.now() },
    }));
    const left = session.expiresAt * 1000 - this.now();
    const t = setTimeout(() => this.set({ phase: "expired", error: "Your sandbox session has expired. Start a new one." }), Math.max(0, Math.min(left, 2 ** 31 - 1)));
    this.timers.add(t);
  }

  selectVendor(key: string) {
    if (this.state.vendors.some((v) => v.key === key)) this.set({ selectedVendor: key });
  }

  private vendor(key?: string): Vendor | undefined {
    const k = key ?? this.state.selectedVendor;
    return this.state.vendors.find((v) => v.key === k);
  }

  /** Pay the selected (or given) vendor from the session budget. */
  async pay(vendorKey?: string): Promise<PaymentRun | null> {
    if (!["ready", "paid", "payment-failed"].includes(this.state.phase) || !this.rail) return null;
    const v = this.vendor(vendorKey);
    if (!v) {
      this.set({ error: "Pick a vendor first." });
      return null;
    }
    const id = ++this.seq;
    const run: PaymentRun = {
      id,
      vendorKey: v.key,
      vendorName: v.name,
      amount: String(Math.round(Number(v.price) * 1e6)),
      status: "running",
      stage: "signed",
      ladder: [],
      tx: null,
      explorerUrl: null,
      settlementId: null,
      reason: null,
      layer: null,
      delivered: null,
      startedAt: this.now(),
      sequencedAt: null,
      verifiedAt: null,
      finalityNote: null,
    };
    this.set((s) => ({ phase: "paying", error: null, payment: run, payments: [run, ...s.payments], selectedVendor: v.key }));
    const update = (patch: Partial<PaymentRun>) =>
      this.set((s) => {
        const cur = s.payments.find((p) => p.id === id);
        if (!cur) return {};
        const next = { ...cur, ...patch };
        return { payments: s.payments.map((p) => (p.id === id ? next : p)), payment: s.payment?.id === id ? next : s.payment };
      });
    const step = (stage: FinalityStage, note?: string) => {
      const cur = this.state.payments.find((p) => p.id === id);
      if (!cur || cur.ladder.some((l) => l.stage === stage)) return;
      const at = this.now();
      update({ stage: stageIndex(stage) >= stageIndex(cur.stage) || stage === "failed" ? stage : cur.stage, ladder: [...cur.ladder, { stage, at, note }] });
      if (stage === "signed" && !this.state.timing.firstSignedAt) this.set((s) => ({ timing: { ...s.timing, firstSignedAt: at } }));
    };
    let out;
    try {
      out = await this.rail.pay(v, step);
    } catch (e) {
      out = { ok: false as const, kind: "error" as const, reason: plainError(e), layer: "browser" as const };
    }
    this.set({ transport: this.rail.transportMode() });
    if (!out.ok) {
      step("failed", out.reason);
      update({ status: "failed", stage: "failed", reason: out.reason, layer: out.layer });
      this.set((s) => (s.phase === "expired" ? {} : { phase: "payment-failed" }));
      return this.state.payments.find((p) => p.id === id) ?? null;
    }
    const at = this.now();
    step("sequenced", "In a block (about 1 s on Aevum). The vendor delivered.");
    update({ status: "settled", tx: out.tx, explorerUrl: out.explorerUrl, settlementId: out.settlementId, delivered: out.body, amount: out.amount, sequencedAt: at });
    this.set((s) => {
      // Count down from what the gateway said was left (it includes payments made before a reload), not from the cap.
      const cap = BigInt(s.session?.cap ?? "0");
      const before = BigInt(s.remaining ?? s.session?.cap ?? "0");
      const left = before > BigInt(out.amount) ? before - BigInt(out.amount) : 0n;
      const spent = (cap > left ? cap - left : 0n).toString();
      const first = s.timing.firstSequencedAt === null;
      const pageStart = this.d.pageStart ?? (typeof performance !== "undefined" ? performance.timeOrigin : null);
      return {
        ...(s.phase === "expired" ? {} : { phase: "paid" as const }),
        spent,
        remaining: left.toString(),
        timing: first
          ? { ...s.timing, firstSequencedAt: at, clickToSettledMs: s.timing.startedAt ? at - s.timing.startedAt : null, pageToSettledMs: pageStart ? Math.round(at - pageStart) : null }
          : s.timing,
      };
    });
    if (out.settlementId) this.followFinality(id, out.settlementId, step, update);
    return this.state.payments.find((p) => p.id === id) ?? null;
  }

  /** Poll the settlement until ZK-verified, failed, or the chain says it doesn't report finality. */
  private followFinality(id: number, settlementId: string, step: (s: FinalityStage, note?: string) => void, update: (p: Partial<PaymentRun>) => void) {
    if (this.org && (this.org.chainId === 440050 || this.org.chainId === 31337)) {
      update({ finalityNote: "This is a local fork, which has no L1 batches or ZK proofs, so the ladder stops at sequenced. On Aevum it continues to verified." });
      return;
    }
    const until = this.now() + this.d.finalityTimeoutMs;
    let nulls = 0;
    const poll = async () => {
      try {
        const st = await this.d.gateway.settlement(settlementId);
        if (st.finality === "virtual") step("virtual", "The batch with this payment has been posted to Ethereum L1.");
        if (st.finality === "verified") {
          step("virtual");
          step("verified", "A ZK proof of the batch was verified on L1. Final.");
          const at = this.now();
          update({ verifiedAt: at });
          if (!this.state.timing.firstVerifiedAt) this.set((s) => ({ timing: { ...s.timing, firstVerifiedAt: at } }));
          return;
        }
        if (st.finality === "failed" || st.status === "failed") {
          step("failed", st.errorMessage ?? "The settlement failed.");
          return;
        }
        if (st.finality === null && ++nulls >= 2) {
          update({ finalityNote: "This chain doesn't report ZK finality (a local fork), so the ladder stops at sequenced." });
          return;
        }
      } catch {
        // transient: keep polling until the deadline
      }
      if (this.now() < until) {
        const t = setTimeout(poll, this.d.pollMs);
        this.timers.add(t);
      } else update({ finalityNote: "Still waiting for the ZK proof; on Aevum this can take a while. The payment itself is done." });
    };
    const t = setTimeout(poll, this.d.pollMs);
    this.timers.add(t);
  }

  /** Run one break-it attempt. */
  async attack(kind: AttackKind): Promise<AttackRun> {
    const r = this.rail;
    const setA = (patch: Partial<AttackRun>) => this.set((s) => ({ attacks: { ...s.attacks, [kind]: { ...s.attacks[kind], ...patch } } }));
    if (!r || !this.state.session) {
      setA({ status: "error", reason: "Start the sandbox first." });
      return this.state.attacks[kind];
    }
    if (kind === "replay" && !r.canReplay()) {
      setA({ status: "needs-payment", reason: "Make one successful payment first; then try to replay it.", layer: "browser", at: this.now() });
      return this.state.attacks[kind];
    }
    const t0 = this.now();
    setA({ status: "running", reason: null, layer: null, code: null, at: t0, ms: null });
    try {
      let out;
      if (kind === "unverified-payee") {
        const v = this.state.vendors.find((x) => !x.verified) ?? this.state.vendors.find((x) => x.key === "shadydata");
        if (!v) throw new Error("The catalog has no unverified vendor to try.");
        out = await r.payUnverified(v);
      } else if (kind === "over-cap") {
        const v = this.state.vendors.find((x) => x.verified);
        if (!v) throw new Error("The catalog has no verified vendor to try.");
        const amount = BigInt(this.state.session.cap) + 10_000n;
        out = await r.payOverCap(v, amount);
        if (out.result === "refused") out = { ...out, reason: `${formatTusd(amount)} against a ${formatTusd(this.state.session.cap)} cap: ${out.reason}` };
      } else out = await r.replay();
      setA({ status: out.result, reason: out.reason, layer: out.layer, code: out.code ?? null, ms: this.now() - t0 });
    } catch (e) {
      setA({ status: "error", reason: plainError(e), ms: this.now() - t0 });
    }
    return this.state.attacks[kind];
  }

  /** Throw the key away and start over. */
  reset() {
    this.gen++;
    this.dispose();
    this.forget();
    this.rail = null;
    this.key = null;
    this.set(this.initial());
  }

  private forget() {
    try {
      this.storage()?.removeItem(STORAGE.sandbox);
    } catch {
      // nothing stored
    }
  }
}

/** The session's limits in plain English: the SDK's describeDelegation on the session link, else from the session. */
export function limitsOf(session: SandboxSession, org: Org): string[] {
  const base = [
    `You can spend at most ${formatTusd(session.cap)} in this session.`,
    `It ends at ${new Date(session.expiresAt * 1000).toLocaleTimeString()}; after that every payment is refused.`,
    "Only ERC-8004-verified vendors can be paid.",
    "The facilitator pays the gas, so you need no tokens.",
  ];
  try {
    const first = session.chain[0];
    if (!first) return base;
    const d = parseDelegation(first);
    if (!d.caveats.length) return base;
    const dep = parseDeployment({ chainId: org.chainId === 440050 ? 44005 : org.chainId, ...org.contracts });
    const ctx = { dep } as unknown as QmContext; // describeDelegation only reads ctx.dep
    // The session link's own limits, plus the rules it inherits from its ancestors (payee checks, breaker),
    // leaving out the ancestors' larger caps and later expiries, which can't apply to this session.
    const own = describeDelegation(ctx, d).slice(1);
    const inherited = session.chain
      .slice(1)
      .flatMap((j) => describeDelegation(ctx, parseDelegation(j)).slice(1))
      .filter((l) => !l.startsWith("At most") && !l.startsWith("Expires"));
    const lines = [...own, ...inherited].filter((l, i, a) => a.indexOf(l) === i);
    return lines.length ? [...lines, base[3]!] : base;
  } catch {
    return base;
  }
}
