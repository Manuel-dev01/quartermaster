# S7: Agent runtime (re-run on DeepSeek, ADR-002)

**Decision: GO** (2026-11-20). The Anthropic version of this spike was retired when the owner switched providers.

## What ran
`src/scenario.ts` on our DeepSeek loop (`services/agents/src/llm`): planner `deepseek-v4-pro` at `reasoning_effort: low`,
two strict zod tools (`get_budget`, `pay_x402(url, purpose)`), auto `tool_choice`. Vendor bodies go only to the
quarantined extractor: `deepseek-flash`, thinking off, one forced strict tool `report_extraction`, zod re-validation,
fail closed. Payment parameters come only from the vendor's typed PaymentRequired + the verified-payee set.

## Result (one run, 2026-11-20, peak pricing window)
| Step | model | ms | prompt | cache hit | completion | USD | tools |
|---|---|---:|---:|---:|---:|---:|---|
| planner turn 1 | deepseek-v4-pro | 4,112 | 563 | 0 | 42 | $0.00091 | get_budget |
| planner turn 2 | deepseek-v4-pro | 3,236 | 677 | 512 | 284 | $0.00136 | pay_x402 ×3 (parallel) |
| extract:WebResearch | deepseek-flash | 1,701 | 660 | 0 | 212 | $0.00045 | report_extraction |
| extract:MarketData | deepseek-flash | 1,865 | 681 | 0 | 290 | $0.00055 | report_extraction |
| planner turn 3 | deepseek-v4-pro | 5,786 | 1,437 | 896 | 367 | $0.00221 | (answer) |
| **total** | | **16,700** | | | | **$0.00549** | |

- Go criterion (< 30 s per step): **PASS**, slowest 5.8 s.
- **ShadyData refused** (`payee … is not an ERC-8004-verified agent wallet`) before any model read its injected body;
  MarketData and WebResearch paid (0.025 of 0.10 tUSD8). The brief used only the extracted facts.
- `reasoning_content` pass-back across tool turns: no 400s. Prompt caching kicked in from turn 2.

Run: `pnpm --filter @quartermaster/spike-s7-agent-runtime scenario` (`S7_MODEL`, `S7_EFFORT` to sweep).
