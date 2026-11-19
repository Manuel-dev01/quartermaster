# Quartermaster

**An org chart for agent money on QDay Aevum.** A CFO grants AI agents budgets as ERC-7710 delegations from a
Kernel v3.1 treasury holding tUSD8. Agents hire other agents, even across companies, and hand them strictly narrower
slices. Every payment redeems the full delegation chain on-chain and settles over x402 v2 to ERC-8004-verified payees.
Disabling one delegation kills the whole branch.

*Budgets flow down. Revocation cascades. Every payment traces back to a human.*

> Based on Aevum Starter Kit (MIT, PQA Labs): https://github.com/qday-io/aevum-starter-kit (commit `b3ee8af`).
> The kit's original README is kept at [`docs/STARTER_KIT_README.md`](docs/STARTER_KIT_README.md).

**Status (16 Nov 2026):** day 0–1 de-risking is done. See [`spikes/`](spikes/README.md) for the S1–S7 results and
[`docs/adr/ADR-001-delegation-layer.md`](docs/adr/ADR-001-delegation-layer.md) for the decisions. Next: Phase 1 contracts (gate G1).
The full README (architecture, addresses, API, threat model) lands in Phase 5.

## Layout
```
contracts/            Foundry, evm_version = "shanghai" (from the kit). lib/: forge-std, OpenZeppelin,
                      MetaMask delegation-framework, erc-8004-contracts (git submodules)
packages/aevum/       kit helpers: chain config, ABIs, EIP-3009, getLogsChunked
packages/sdk/         @quartermaster/sdk
packages/x402-aevum/  x402 v2 facilitator core + merchant middleware
packages/mcp/         MCP server
services/             facilitator, agents, indexer, receipts, vendors
apps/console/         Next.js console (from the kit's web/)
spikes/               S1–S7, one folder each with a RESULT.md
docs/                 Aevum reference, ADRs, Discord questions, submission checklist
tools/                check-shanghai.mjs (kit's opcode checker, hardened)
scripts/              probe-aevum.sh, fork.sh, fork-deal.sh, run-alto-fork.sh, init-submodules.sh
```

## Quickstart (dev)
Needs Node 22+, pnpm, Foundry, and gitleaks (the pre-commit hook refuses to run without it).
```bash
bash scripts/init-submodules.sh      # only the Solidity sources we compile (shallow)
pnpm install                         # also points git at .githooks (gitleaks pre-commit)
pnpm contracts:build && pnpm contracts:test
pnpm typecheck
bash scripts/fork.sh                 # = make fork: local Aevum copy, Shanghai rules, chain 440050, :8555
```

## Aevum facts we rely on
Chain 44005, Polygon CDK validium (fork 12), Shanghai EVM (no TSTORE/TLOAD/MCOPY), HTTPS only, `eth_getLogs` ≤ 1,000
blocks, legacy txs, EntryPoint v0.7 + Kernel v3.1, bundler `https://bundler.qday.info` (Rundler). Details and
gotchas: [`docs/AEVUM_REFERENCE.md`](docs/AEVUM_REFERENCE.md).

## License
MIT. See [`LICENSE`](LICENSE) (the starter kit's, kept as required) and [`NOTICE.md`](NOTICE.md) for every
third-party dependency and its license.
