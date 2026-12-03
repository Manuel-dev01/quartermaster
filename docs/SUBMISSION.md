# DoraHacks BUIDL submission: Quartermaster

Paste-ready text for the BUIDL form at dorahacks.io/hackathon/2442. Fields marked **TODO** are filled in on submission
day. Keep the numbers in sync with [EVIDENCE.md](EVIDENCE.md).

---

## Name
Quartermaster

## One-liner (vision field)
An org chart for agent money on QDay Aevum. Humans grant AI agents revocable, on-chain budgets. Agents hire agents
with strictly narrower slices. Every x402 payment carries its authority chain back to a human signature, goes only
to ERC-8004-verified payees, and one transaction freezes a whole branch.

## Links
- **Live app (no wallet needed):** https://quartermaster-console.vercel.app
- **Try a payment in about 15 s:** https://quartermaster-console.vercel.app/try
- **The full story, replaying a real Aevum run:** https://quartermaster-console.vercel.app/story
- **Public x402 facilitator for Aevum:** https://backend-production-0fb17e65.up.railway.app/facilitator/supported
- **Repository (MIT):** https://github.com/Manuel-dev01/quartermaster
- **Demo video:** **TODO** (YouTube, unlisted)
- **Evidence pack (addresses, tx hashes, test counts, soak):** https://github.com/Manuel-dev01/quartermaster/blob/main/docs/EVIDENCE.md
- **Commit judged:** **TODO** (`git rev-parse HEAD` on submission day)

## Description

### The problem
AI agents now buy APIs, data and work from other agents. Today each one gets a flat key or a card. A flat key can't
hand a sub-agent a smaller budget. A card can't pay one cent for an API call, and it can't pay an agent at another
company. And when a prompt injection turns an agent against its owner, nothing on the payment path says no. In May
2026, a prompt hidden in Morse code made an AI agent's wallet send about $150,000 to a stranger.

### What Quartermaster does
- **Budgets as delegations.** A Kernel v3.1 treasury holding tUSD8 grants each agent an ERC-7710 delegation: a cap,
  a per-period limit, an expiry, a purpose and a verified-payee rule. Granting one costs no gas and takes one
  signature.
- **Agents hire agents.** An agent can redelegate a strictly narrower slice to a sub-agent, or hire an agent from
  another company with a fee in escrow, released only after an ERC-8004 validator scores the delivery.
- **The chain enforces it.** Every payment is an x402 v2 payment that carries the full delegation chain in calldata.
  Aevum checks every limit at every level in the same transaction. A payment to an unverified payee, or over any cap
  in the chain, reverts on-chain.
- **Kill switches.** A guardian breaker can quarantine one agent or freeze a whole branch in one transaction, the
  outside contractor included. A watchtower does it automatically when an agent starts getting refused.
- **Receipts that finance can use.** Every payment traces back to a human signature. Each receipt shows Aevum's CDK
  finality: sequenced, virtual, then ZK-verified.

### Built for Aevum
- **Smart accounts:** Kernel v3.1 on EntryPoint v0.7.
- **tUSD8:** EIP-3009 with ERC-1271, so the treasury itself can sign payments.
- **Speed:** one-second blocks.
- **Finality:** CDK finality tracking.
- **Shanghai-safe:** every contract we deploy, third-party bytecode included, passes the Shanghai opcode check.

### What we shipped for other Aevum builders
- **x402 facilitator:** a public x402 v2 facilitator on Aevum (`exact` on `eip155:44005`, with both `eip3009`
  and `erc7710`).
- **ERC-8004 registries:** identity, reputation and validation, deployed on Aevum.
- **Three new caveat enforcers:** VerifiedPayee, CircuitBreaker and PurposeTag.
- **Tooling:** a TypeScript SDK, x402 merchant middleware and an MCP server, so any agent can get a budget.

### Proof on Aevum (chain 44005)
- **Unattended showcase:** 165.8 s, 10 transactions, every check passed, twice in a row. It covers:
  - a 3-level delegated payment;
  - a CFO single-use approval;
  - a cross-company hire with escrow and validation;
  - an injection attack refused on-chain;
  - the watchtower quarantine;
  - "Freeze Growth" in one transaction.
- **Red team:** 7 of 7 attack cases blocked on Aevum, each with a reverted transaction: injection, lookalike payee,
  over-delegation, runaway loop, replay, expired grant, revoked ancestor.
- **First-time visitor:** from the landing page to a settled payment on Aevum in **14.4 s**, with no wallet and no gas.
- **Every path has run on Aevum:**
  - x402 `eip3009` payments from both an EOA and the Kernel treasury (ERC-1271);
  - escrow release by validation, by buyer accept and by refund after the deadline;
  - ERC-8004 feedback that carries proof of payment;
  - one-UserOp treasury setup from a fresh wallet;
  - a realm-wide freeze.
- **Soak:** **1,050** settled micro-payments over 26 hours, unattended, 98.31% success, 0 reverted transactions, about
  542k gas each; 1,007 already ZK-verified when the run stopped ([soak report](https://github.com/Manuel-dev01/quartermaster/blob/main/docs/evidence/soak-44005.md)).
- **Tests and security:**
  - 66 contract tests;
  - invariants I1–I7 hold at 100,000 runs (6.4M calls each);
  - 390 TypeScript tests, all reproducible from a fresh clone with `pnpm test`;
  - a Slither pass and a written threat model.
- **Admin powers:** handed from the deployer key to the treasury, so changing them takes a CFO-signed UserOp.

### Key contracts
| Contract | Address |
|---|---|
| Acme treasury (Kernel v3.1) | `0xC19314F353a846E5E3332c69B596CC7731295A68` |
| KernelDelegationManager | `0xD2cB139905fbe06fc8770905D8ba3d77D9e98008` |
| VerifiedPayeeEnforcer | `0xa80268c95013adb59D8679c854d5fC86e9143c99` |
| CircuitBreakerEnforcer / BreakerRegistry | `0x9ff3f4e28b6B641fFe1A2510c7AC7e680b9C4105` / `0x6CB3A2d7E9F05584Bf0aF3136fA714a023D23f70` |
| EngagementEscrow | `0x96A44Cc7fe66200B4FD4B4aF9D872D84D0012fb5` |
| ERC-8004 Identity / Reputation / Validation | `0x333Af68776cC483b461C13F76C61E757c912BE66` / `0x5a26F5349f1290A6936d6b0738a8d2a0Bf9b74cc` / `0x34E13f83953bA96Ea8817Ee70b5950851EDf6fF9` |

The full list with explorer links is in the evidence pack.

### Prior art, honestly
ERC-7710 redelegation exists, for example in the MetaMask Delegation Framework, which we build on. Our contribution:
- agents hiring agents across organizations, with verified payees and lineage receipts;
- the new enforcers;
- a public `erc7710` x402 facilitator;
- CDK finality in receipts;
- all of it live on QDay first.

### Limits we know about
- It runs on testnet.
- The Aevum explorer's verifier is broken, so sources are published in the repo rather than verified on the explorer.
- QDay's bundler doesn't accept our UserOps yet, so admin operations go through `handleOps` directly.
- Open security items are listed in `docs/security/CHECKLIST.md`.

### Business
- **Customers:** companies running agent fleets, agent platforms that embed budgets, and x402 merchants that want
  buyers backed by a mandate.
- **Pricing:** an MIT open-source core; a hosted control plane (free up to 3 agents, then per active agent); a small
  capped facilitator fee.
- **Path to mainnet:** an audit, the same CREATE2 addresses on mainnet, and a post-quantum upgrade path for the root
  signature.

## Tracks / tags
Agentic payments · x402 · ERC-8004 · ERC-7710 · Account abstraction · Aevum

## Team
**TODO**: list every member with their DoraHacks handle (all must be registered).

## Licence
MIT. Based on the Aevum Starter Kit (MIT, PQA Labs). Third-party licences are listed in `NOTICE.md`.
