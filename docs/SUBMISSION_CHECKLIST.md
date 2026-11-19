# Submission checklist (DoraHacks: dorahacks.io/hackathon/2442)

Internal target: **Thu 10 Dec 18:00 UTC**. Hard deadline: Fri 11 Dec 08:00 UTC. Submit early, because the portal slows down near the end.

## Required
- [ ] The public GitHub repo opens in a logged-out browser
- [ ] No private keys, `.env` files or API keys anywhere in the repo **or its history** (gitleaks clean)
- [ ] A README that lets a stranger run the project (quickstart, env var table, `docker compose up`)
- [ ] Contracts and the app are deployed on **Aevum (44005)**, not another network
- [ ] Evidence of Aevum integration: addresses with explorer links, the exact deployed commit, and curated tx hashes
- [ ] A live deployment URL (console plus judge sandbox) and/or a Docker image
- [ ] The demo video (3–5 min) loads without a login
- [ ] Project docs: problem, architecture, core workflows, tech list
- [ ] All team members are listed and registered

## Evidence pack (15–20 tx hashes)
- [ ] Treasury deploy and executor install (UserOp)
- [ ] Root grant redeemed: the first delegated payment
- [ ] A 3-level redelegated x402 payment (`erc7710`)
- [ ] An EIP-3009 x402 payment
- [ ] A blocked attempt: unverified payee or over the cap
- [ ] Breaker trip (guardian)
- [ ] Cascade revoke (`disableDelegation`), then a failed follow-up spend
- [ ] A human approval via single-use delegation
- [ ] Escrow release and escrow refund
- [ ] ERC-8004 registrations, `setAgentWallet`, and feedback with proof of payment
- [ ] Soak stats: total Aevum txs, distinct agents, blocked attempts

## Docs (rubric: Docs and Ecosystem)
- [ ] Architecture diagrams: system, payment sequence, delegation chain, finality states
- [ ] API reference for the SDK, facilitator and MCP tools, with examples
- [ ] A breakdown of each integration: Kernel v3.1, EntryPoint v0.7 and bundler, tUSD8 v2.2, x402 v2, ERC-7710, ERC-8004, CDK finality
- [ ] Assumptions, limitations and roadmap; `THREAT_MODEL.md`; `NOTICE.md` (third-party licenses)
- [ ] The public facilitator URL and the deployed registries announced in Discord; issues filed with QDay

## Demo Day (15 Dec 06:00 UTC / 07:00 WAT)
- [ ] 5 rehearsals of the 4:30 script
- [ ] The scenario runner works from a clean state
- [ ] Fresh pre-funded accounts
- [ ] A backup recording is ready
- [ ] Facilitator gas is topped up; the uptime monitor is on
