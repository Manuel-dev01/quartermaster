# Quartermaster: standing rules

Hackathon: QDay **Aevum Builder Challenge #1** (DoraHacks 2442). Hard deadline **2026-12-11 08:00 UTC**; feature freeze 2026-12-06.
Source of truth: `PLAN.md`. Chain facts: `docs/AEVUM_REFERENCE.md`. Progress log: `DEVLOG.md`. Decisions: `docs/adr/`.

## Chain rules (Aevum, chain 44005, Polygon CDK validium)
- Compile **every** Solidity target with `evm_version = "shanghai"`. `TSTORE`, `TLOAD`, `MCOPY` and the blob opcodes are invalid on Aevum.
  - Never use OpenZeppelin `*Transient` contracts.
  - Run the kit's `tools/check-shanghai.mjs` on our bytecode **and** on any third-party bytecode we deploy.
  - Local chains must run with `--hardfork shanghai`. A plain anvil fork hides the problem.
- There's no P-256 precompile, no EIP-7702 and no WebSocket. Poll over HTTPS. Fetch `eth_getLogs` in chunks of at most 1,000 blocks.
- Send legacy (type-0) transactions, as the kit and QDay's faucet do.
- Keep on-chain logic light; zkEVM counters can reject heavy transactions. Measure gas for anything new before relying on it.
- Kernel v3.1 is the smart account. The meta-factory isn't deployed, so use `useMetaFactory: false`.
- tUSD8 (`0x456569838f1d43009A91ebA4263147Afd7233483`) has 6 decimals; its EIP-712 domain is name `tUSD8`, version `"2"`. Use the bytes-signature overloads for ERC-1271 payers.
- Treat the EIP-3009 nonce as the idempotency key. Never auto-retry a settle without first reconciling `authorizationState` and the tx receipt.

## Security rules
- Never commit or print private keys, `.env` files or API keys. gitleaks must pass. Keys live in Foundry encrypted keystores or envelope-encrypted vault files.
- Agent keys are never placed in LLM context. Only the isolated signer process touches them.
- Payment parameters (payee, amount, asset) come **only** from typed sources: x402 `PaymentRequired` and the ERC-8004 registry. Never from model free text. Untrusted content goes through the quarantined extractor.
- Any broadcast from my keystores, any deploy to a hosting service, any GitHub push or npm publish, and any Discord post: prepare it, then ask me to run it.

## Eligibility and licensing
- All code is written inside the build window, starting 2026-11-16. **Never copy code from earlier projects**, including other hackathon builds. Licensed OSS dependencies are fine.
- Keep the starter kit's MIT `LICENSE` and `NOTICE.md`. Record every third-party dependency and its license in `NOTICE.md`. Keep upstream license headers on any copied file.
- Our code is MIT.

## Engineering rules
- TypeScript (pnpm workspace, Node 22) and Foundry. Use viem rather than ethers.
- Agent LLM provider is **DeepSeek** (my decision, 2026-11-19; see `docs/adr/ADR-002-llm-provider.md`): the official `openai` TS SDK pointed at `https://api.deepseek.com/beta`, models `deepseek-v4-pro` (planner) and `deepseek-flash` (extractor, sub-agents), explicit `reasoning_effort`, `strict: true` tools, zod validation of every tool input and extractor output, `reasoning_content` passed back in tool loops, and typed retries for 429/500/503. Key `DEEPSEEK_API_KEY` in `.env`.
- Solidity changes need unit tests, fuzz tests where relevant, and they must keep the invariant suite green:
  - (I1) Cumulative redemptions through any delegation never exceed its cap.
  - (I2) A disabled or expired link blocks every chain that contains it.
  - (I3) Child authority is always within its parent's.
  - (I4) No tUSD8 leaves the treasury except through a valid chain or a root UserOp.
  - (I5) Every payee is in the verified set.
  - (I6) A tripped breaker means no redemption.
  - (I7) Escrow conserves funds: funded = released + refunded + held.
- Every async step surfaces a status: signed → submitted → sequenced → verified. Errors are written in plain language.

## Process rules
- Work toward the current gate in `PLAN.md` §8. After the freeze, only bug fixes, docs and explicitly optional stretch items.
- End every session by appending to `DEVLOG.md`: what got done, tx hashes with explorer links, decisions, blockers, next.
- **Git: commit messages and PR descriptions carry no AI attribution.** No `Co-Authored-By: Claude` and no "Generated with Claude Code" lines.
