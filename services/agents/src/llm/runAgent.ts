/**
 * Our tool loop for DeepSeek (ADR-002). Why not a generic runner: in thinking mode DeepSeek requires the
 * assistant's `reasoning_content` to be sent back on every later request of a tool conversation (else HTTP 400),
 * and we want per-turn hooks (approval gates, audit log, metrics) under our control.
 */
import type OpenAI from "openai";
import { costUsd, isPeak, withRetry, type ModelId, type ReasoningEffort, type DeepSeekUsage } from "./deepseek.js";
import { parseArgs, toOpenAiTool, type Tool } from "./tools.js";

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export interface StepRecord {
  step: string;
  model: ModelId;
  ms: number;
  promptTokens: number;
  cacheHit: number;
  completionTokens: number;
  usd: number;
  finish: string | null;
  toolCalls: string[];
}

export interface RunOptions {
  client: OpenAI;
  model: ModelId;
  system: string;
  user: string;
  tools: Tool[];
  effort: ReasoningEffort;
  maxSteps?: number;
  maxTokens?: number;
  label?: string;
  /** Called before each tool runs; return a string to refuse the call with that reason (approval gate). */
  beforeTool?: (name: string, input: unknown) => Promise<string | void> | string | void;
  onStep?: (s: StepRecord) => void;
}

export interface RunResult {
  text: string;
  steps: StepRecord[];
  messages: Msg[];
  stoppedBy: "answer" | "max-steps" | "length";
}

export async function runAgent(o: RunOptions): Promise<RunResult> {
  const messages: Msg[] = [
    { role: "system", content: o.system },
    { role: "user", content: o.user },
  ];
  const byName = new Map(o.tools.map((t) => [t.name, t]));
  const tools = o.tools.map(toOpenAiTool);
  const steps: StepRecord[] = [];

  for (let turn = 1; turn <= (o.maxSteps ?? 8); turn++) {
    const t0 = performance.now();
    const res = await withRetry(() =>
      o.client.chat.completions.create({
        model: o.model,
        messages,
        tools: tools.length ? tools : undefined,
        tool_choice: tools.length ? "auto" : undefined,
        max_tokens: o.maxTokens ?? 16_000,
        // DeepSeek-specific body field (the OpenAI types don't know "none"/"max").
        reasoning_effort: o.effort,
      } as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming),
    );
    const choice = res.choices[0];
    if (!choice) throw new Error("DeepSeek returned no choices.");
    const msg = choice.message as OpenAI.Chat.Completions.ChatCompletionMessage & { reasoning_content?: string | null };
    const usage = (res.usage ?? { prompt_tokens: 0, completion_tokens: 0 }) as DeepSeekUsage;
    const record: StepRecord = {
      step: `${o.label ?? "agent"} turn ${turn}`,
      model: o.model,
      ms: Math.round(performance.now() - t0),
      promptTokens: usage.prompt_tokens,
      cacheHit: usage.prompt_cache_hit_tokens ?? 0,
      completionTokens: usage.completion_tokens,
      usd: costUsd(o.model, usage),
      finish: choice.finish_reason,
      toolCalls: (msg.tool_calls ?? []).map((c) => (c.type === "function" ? c.function.name : c.type)),
    };
    steps.push(record);
    o.onStep?.(record);

    // Keep reasoning_content: DeepSeek requires it back in tool loops.
    messages.push({
      role: "assistant",
      content: msg.content ?? "",
      ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
      ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
    } as Msg);

    if (choice.finish_reason === "length") return { text: msg.content ?? "", steps, messages, stoppedBy: "length" };
    const calls = msg.tool_calls ?? [];
    if (!calls.length) return { text: msg.content ?? "", steps, messages, stoppedBy: "answer" };

    // Run every call from this turn, then append all results.
    const results = await Promise.all(
      calls.map(async (c) => {
        if (c.type !== "function") return { id: c.id, content: JSON.stringify({ error: "Unsupported tool type." }) };
        const tool = byName.get(c.function.name);
        if (!tool) return { id: c.id, content: JSON.stringify({ error: `Unknown tool ${c.function.name}.` }) };
        const parsed = parseArgs(tool, c.function.arguments);
        if (!parsed.ok) return { id: c.id, content: JSON.stringify({ error: parsed.error }) };
        const refusal = await o.beforeTool?.(tool.name, parsed.input);
        if (refusal) return { id: c.id, content: JSON.stringify({ status: "refused", reason: refusal }) };
        try {
          return { id: c.id, content: await tool.run(parsed.input) };
        } catch (err) {
          return { id: c.id, content: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) };
        }
      }),
    );
    for (const r of results) messages.push({ role: "tool", tool_call_id: r.id, content: r.content });
  }
  return { text: "", steps, messages, stoppedBy: "max-steps" };
}

export function stepsTable(steps: StepRecord[]): string {
  const total = steps.reduce((a, s) => ({ ms: a.ms + s.ms, usd: a.usd + s.usd }), { ms: 0, usd: 0 });
  return [
    `pricing window: ${isPeak() ? "peak" : "off-peak (half price)"}`,
    "| Step | model | ms | prompt | cache hit | completion | USD | finish | tools |",
    "|---|---|---:|---:|---:|---:|---:|---|---|",
    ...steps.map(
      (s) =>
        `| ${s.step} | ${s.model} | ${s.ms.toLocaleString("en-US")} | ${s.promptTokens} | ${s.cacheHit} | ${s.completionTokens} | $${s.usd.toFixed(5)} | ${s.finish} | ${s.toolCalls.join(", ")} |`,
    ),
    `| **total** | | **${total.ms.toLocaleString("en-US")}** | | | | **$${total.usd.toFixed(5)}** | | |`,
  ].join("\n");
}
