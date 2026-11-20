/**
 * Strict tools from zod schemas. DeepSeek's strict mode (beta base URL) validates arguments server-side, but only
 * for a JSON Schema subset: every property required, additionalProperties false, no minLength/maxLength,
 * minItems/maxItems. We generate the schema from zod, strip what DeepSeek rejects, and re-validate every call with
 * zod anyway (arguments arrive as a JSON string and can still be malformed).
 */
import { z } from "zod";
import type OpenAI from "openai";

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run: (input: z.infer<S>) => Promise<string> | string;
}

export function defineTool<S extends z.ZodType>(t: Tool<S>): Tool<S> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(t.name)) throw new Error(`Invalid tool name: ${t.name}`);
  return t;
}

const UNSUPPORTED = new Set(["$schema", "minLength", "maxLength", "minItems", "maxItems"]);

/** JSON Schema for DeepSeek strict mode. Optional fields aren't allowed: use `.nullable()` instead. */
export function strictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  const clean = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(clean);
    if (!node || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) if (!UNSUPPORTED.has(k)) out[k] = clean(v);
    if (out.type === "object") {
      const props = (out.properties ?? {}) as Record<string, unknown>;
      out.properties = props;
      out.required = Object.keys(props);
      out.additionalProperties = false;
    }
    return out;
  };
  return clean(raw) as Record<string, unknown>;
}

export function toOpenAiTool(t: Tool): OpenAI.Chat.Completions.ChatCompletionTool {
  return {
    type: "function",
    function: { name: t.name, description: t.description, parameters: strictJsonSchema(t.schema), strict: true },
  };
}

export type ParsedCall = { ok: true; input: unknown } | { ok: false; error: string };

/** Parse + validate a tool call's JSON arguments. Never throws. */
export function parseArgs(t: Tool, json: string): ParsedCall {
  let value: unknown;
  try {
    value = JSON.parse(json || "{}");
  } catch {
    return { ok: false, error: "Arguments were not valid JSON." };
  }
  const r = t.schema.safeParse(value);
  return r.success ? { ok: true, input: r.data } : { ok: false, error: `Arguments failed validation: ${r.error.message}` };
}
