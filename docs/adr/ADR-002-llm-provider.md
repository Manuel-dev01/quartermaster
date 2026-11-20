# ADR-002: Agent LLM provider is DeepSeek

- **Status:** Accepted, 2026-11-19 (owner's decision; supersedes the Claude/Anthropic agent stack in PLAN.md §3 and §7.3 item 9).
- **Context:** the owner chose DeepSeek and supplied `DEEPSEEK_API_KEY`. Docs read 2026-11-19 (changelog 2026-11-13):
  OpenAI-compatible Chat Completions at `https://api.deepseek.com` (beta features at `/beta`), models
  `deepseek-v4-pro` (V4-Pro-0813) and `deepseek-flash` (V4.1-Flash-1017), 1M context, thinking on by default with
  `reasoning_effort` none|low|high|max, tool calls in thinking mode, `strict` tool schemas on the beta URL,
  `response_format: json_object` only (no JSON-schema mode). `GET /models` confirmed both ids live with our key.

## Decision
| Concern | Choice |
|---|---|
| SDK | official `openai` npm SDK (7.60.0) with `baseURL https://api.deepseek.com/beta`, SDK retries off |
| Models | planner/orchestrator `deepseek-v4-pro`; extractor and sub-agents `deepseek-flash` |
| Agent loop | our own (`services/agents/src/llm/runAgent.ts`): DeepSeek returns HTTP 400 unless the assistant's `reasoning_content` is sent back on every later request of a tool conversation, and we want per-turn hooks (approval gates via `beforeTool`, audit, metrics) |
| Tools | `strict: true`, JSON Schema generated from zod and stripped to DeepSeek's subset (all properties required, `additionalProperties: false`, no min/maxLength or min/maxItems); every call re-validated with zod; `tool_choice: "auto"` for planners |
| Structured output (extractor) | one strict tool `report_extraction` forced by a named `tool_choice` with thinking disabled (DeepSeek only allows named/required choices in non-thinking mode), so the server enforces the schema; zod re-validation; fail closed |
| Injection defence | unchanged: payment parameters only from typed sources (x402 PaymentRequired, ERC-8004); vendor text only reaches the quarantined extractor |
| Errors | typed: retry 429/500/503 and connection errors with jittered backoff; 401/402/400/422 surface in plain language (402 = balance exhausted) |
| Refusal fallbacks | not applicable (Anthropic-specific); a failed or invalid extraction fails closed instead |

## Consequences
- Cost: flash $0.15–0.30 / 1M input (cache miss), $0.60–1.20 / 1M output; v4-pro $0.66–1.32 / $1.98–3.96 (off-peak/peak;
  peak = 01–04 and 06–10 UTC Mon–Fri). The cost table in `deepseek.ts` tracks both windows.
- Concurrency is per account (flash 2,500, v4-pro 500); the soak in Phase 5 uses scripted agents, not the LLM.
- S7 is re-run on this stack; the Anthropic version is retired. Nothing in the contracts or payment rails depends on the provider.
