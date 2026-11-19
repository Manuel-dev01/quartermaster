import type Anthropic from "@anthropic-ai/sdk";

export const MODEL = "claude-opus-5-5";

/** Claude Opus 5.5 list prices, USD per million tokens (claude-api skill, cached 2026-11-03). */
const PRICE = { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite5m: 5.0 };

export interface StepMetrics {
  step: string;
  ms: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
  stop: string | null;
  servedBy: string;
  fellBack: boolean;
}

export const steps: StepMetrics[] = [];

export function record(step: string, msg: Anthropic.Beta.BetaMessage, ms: number): StepMetrics {
  const u = msg.usage;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const usd =
    (u.input_tokens * PRICE.input + u.output_tokens * PRICE.output + cacheRead * PRICE.cacheRead + cacheWrite * PRICE.cacheWrite5m) /
    1e6;
  const fellBack = (u.iterations ?? []).some((it) => it.type === "fallback_message");
  const m: StepMetrics = {
    step,
    ms: Math.round(ms),
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheRead,
    cacheWrite,
    usd,
    stop: msg.stop_reason,
    servedBy: msg.model,
    fellBack,
  };
  steps.push(m);
  return m;
}

export function table(): string {
  const rows = steps.map(
    (s) =>
      `| ${s.step} | ${s.ms.toLocaleString("en-US")} | ${s.inputTokens} | ${s.outputTokens} | ${s.cacheRead} | $${s.usd.toFixed(4)} | ${s.stop} | ${s.servedBy}${s.fellBack ? " (fallback)" : ""} |`,
  );
  const total = steps.reduce((a, s) => ({ ms: a.ms + s.ms, usd: a.usd + s.usd }), { ms: 0, usd: 0 });
  return [
    "| Step | ms | in | out | cache read | USD | stop | served by |",
    "|---|---:|---:|---:|---:|---:|---|---|",
    ...rows,
    `| **total** | **${total.ms.toLocaleString("en-US")}** | | | | **$${total.usd.toFixed(4)}** | | |`,
  ].join("\n");
}
