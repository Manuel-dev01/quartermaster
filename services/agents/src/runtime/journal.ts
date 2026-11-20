/**
 * The run journal: every model step, chain step and payment, with plain-language status. The showcase prints it as
 * the step table and writes it to the evidence files; the ledger rows are what finance exports.
 */
import type { Address, Hex } from "viem";
import type { StepRecord } from "../llm/index.js";

export interface JournalStep {
  step: string;
  actor: string;
  kind: "llm" | "chain" | "payment" | "policy" | "approval" | "alert" | "info";
  model?: string;
  ms: number;
  promptTokens?: number;
  cacheHit?: number;
  completionTokens?: number;
  usd?: number;
  tx?: Hex[];
  status: string;
  note?: string;
  at: string;
}

export interface LedgerRow {
  at: string;
  agent: string;
  payer: Address;
  vendor: string;
  vendorAgentId: string;
  payTo: Address;
  amount: string;
  purpose: Hex;
  tx: Hex;
  settlementId?: string;
  /** leaf first, root last; the root's delegator is the treasury and its signature the CFO's */
  chain: Hex[];
  rootSignedBy: string;
  approval?: string;
  kind: "x402" | "escrow-fund" | "escrow-release";
}

export interface Alert {
  at: string;
  level: "warning" | "critical";
  agent: string;
  message: string;
  tx?: Hex;
}

export class Journal {
  readonly steps: JournalStep[] = [];
  readonly ledger: LedgerRow[] = [];
  readonly alerts: Alert[] = [];
  constructor(private readonly echo: (line: string) => void = () => {}) {}

  add(s: Omit<JournalStep, "at"> & { at?: string }): JournalStep {
    const full = { at: new Date().toISOString(), ...s };
    this.steps.push(full);
    const tx = full.tx?.length ? ` tx ${full.tx.join(", ")}` : "";
    this.echo(`[${full.actor}] ${full.step}: ${full.status}${full.note ? ` (${full.note})` : ""}${tx}`);
    return full;
  }

  llm(actor: string, r: StepRecord): void {
    this.add({
      step: r.step,
      actor,
      kind: "llm",
      model: r.model,
      ms: r.ms,
      promptTokens: r.promptTokens,
      cacheHit: r.cacheHit,
      completionTokens: r.completionTokens,
      usd: r.usd,
      status: r.finish ?? "?",
      note: r.toolCalls.length ? `tools: ${r.toolCalls.join(", ")}` : undefined,
    });
  }

  pay(row: Omit<LedgerRow, "at">): void {
    this.ledger.push({ at: new Date().toISOString(), ...row });
  }

  alert(a: Omit<Alert, "at">): void {
    const full = { at: new Date().toISOString(), ...a };
    this.alerts.push(full);
    this.echo(`ALERT (${a.level}) ${a.agent}: ${a.message}${a.tx ? ` tx ${a.tx}` : ""}`);
  }

  totals() {
    const llm = this.steps.filter((s) => s.kind === "llm");
    return {
      llmSteps: llm.length,
      usd: llm.reduce((a, s) => a + (s.usd ?? 0), 0),
      tokens: llm.reduce((a, s) => a + (s.promptTokens ?? 0) + (s.completionTokens ?? 0), 0),
      llmMs: llm.reduce((a, s) => a + s.ms, 0),
      slowestLlmMs: llm.reduce((a, s) => Math.max(a, s.ms), 0),
      txs: this.steps.flatMap((s) => s.tx ?? []).length,
    };
  }

  table(): string {
    const fmt = (n?: number) => (n === undefined ? "" : n.toLocaleString("en-US"));
    const t = this.totals();
    return [
      "| # | actor | step | model | ms | tokens (in/out) | USD | status | tx |",
      "|---:|---|---|---|---:|---|---:|---|---|",
      ...this.steps.map(
        (s, i) =>
          `| ${i + 1} | ${s.actor} | ${s.step.replace(/\|/g, "/")} | ${s.model ?? ""} | ${fmt(s.ms)} | ${s.promptTokens !== undefined ? `${s.promptTokens}/${s.completionTokens}` : ""} | ${s.usd !== undefined ? `$${s.usd.toFixed(5)}` : ""} | ${(s.status + (s.note ? `: ${s.note}` : "")).replace(/\|/g, "/").slice(0, 160)} | ${(s.tx ?? []).map((h) => h.slice(0, 10) + "…").join(" ")} |`,
      ),
      `| | | **total** | | **${fmt(t.llmMs)}** (LLM) | **${fmt(t.tokens)}** | **$${t.usd.toFixed(5)}** | ${t.llmSteps} LLM steps | ${t.txs} txs |`,
    ].join("\n");
  }
}

/** Raw vendor/provider bodies, by handle. Never shown to a model: tools pass handles, code reads the content. */
export class Artifacts {
  private readonly items = new Map<string, { owner: string; vendor: string; body: unknown; tx?: Hex }>();
  private n = 0;
  put(owner: string, vendor: string, body: unknown, tx?: Hex): string {
    const id = `art-${++this.n}`;
    this.items.set(id, { owner, vendor, body, tx });
    return id;
  }
  get(owner: string, id: string) {
    const a = this.items.get(id);
    return a && a.owner === owner ? a : undefined;
  }
}
