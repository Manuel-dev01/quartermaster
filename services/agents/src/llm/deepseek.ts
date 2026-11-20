/**
 * DeepSeek client and pricing (ADR-002). DeepSeek speaks the OpenAI Chat Completions format; we use the official
 * `openai` SDK pointed at the beta base URL (needed for `strict` tool schemas).
 * Docs read 2026-11-19: https://api-docs.deepseek.com (changelog 2026-11-13).
 */
import OpenAI from "openai";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com/beta";

/** Planner/orchestrator vs workers (extractor, sub-agents). */
export const MODELS = {
  planner: "deepseek-v4-pro",
  worker: "deepseek-flash",
} as const;
export type ModelId = (typeof MODELS)[keyof typeof MODELS];

export type ReasoningEffort = "none" | "low" | "high" | "max";

export function createDeepSeekClient(apiKey = process.env.DEEPSEEK_API_KEY): OpenAI {
  if (!apiKey) {
    throw new Error("DEEPSEEK_API_KEY is not set. Put it in the repo-root .env (git-ignored) and run with --env-file.");
  }
  // Retries are ours (typed, jittered, and never for 4xx), so the SDK's are off.
  return new OpenAI({ baseURL: DEEPSEEK_BASE_URL, apiKey, maxRetries: 0, timeout: 120_000 });
}

/** USD per 1M tokens. Peak = 01:00–04:00 and 06:00–10:00 UTC, Mon–Fri (off-peak is half). */
const PRICES: Record<ModelId, { hit: number; miss: number; out: number }> = {
  "deepseek-flash": { hit: 0.006, miss: 0.3, out: 1.2 },
  "deepseek-v4-pro": { hit: 0.044, miss: 1.32, out: 3.96 },
};

export function isPeak(d = new Date()): boolean {
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = d.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

export interface DeepSeekUsage {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
}

export function costUsd(model: ModelId, u: DeepSeekUsage, at = new Date()): number {
  const p = PRICES[model];
  const factor = isPeak(at) ? 1 : 0.5;
  const hit = u.prompt_cache_hit_tokens ?? 0;
  const miss = u.prompt_cache_miss_tokens ?? Math.max(0, u.prompt_tokens - hit);
  return ((hit * p.hit + miss * p.miss + u.completion_tokens * p.out) / 1e6) * factor;
}

/** Plain-language errors for the statuses DeepSeek documents. */
export function describeApiError(err: unknown): string {
  if (err instanceof OpenAI.APIError) {
    switch (err.status) {
      case 401:
        return "DeepSeek rejected the API key (401). Check DEEPSEEK_API_KEY in .env.";
      case 402:
        return "DeepSeek balance is exhausted (402). Top up at https://platform.deepseek.com.";
      case 422:
      case 400:
        return `DeepSeek refused the request as invalid (${err.status}): ${err.message}`;
      case 429:
        return "DeepSeek rate/concurrency limit hit (429).";
      case 500:
      case 503:
        return `DeepSeek is overloaded or erroring (${err.status}).`;
      default:
        return `DeepSeek API error ${err.status ?? "?"}: ${err.message}`;
    }
  }
  return err instanceof Error ? err.message : String(err);
}

export function isRetryable(err: unknown): boolean {
  if (err instanceof OpenAI.APIConnectionError) return true;
  return err instanceof OpenAI.APIError && [429, 500, 503].includes(err.status ?? 0);
}

/** Jittered exponential backoff, only for 429/500/503 and connection errors. */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRetryable(err) || i >= attempts - 1) throw new Error(describeApiError(err), { cause: err });
      const wait = Math.min(8_000, 500 * 2 ** i) * (0.5 + Math.random());
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
