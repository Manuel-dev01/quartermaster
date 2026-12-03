# Quartermaster docs

Start with the [project README](../README.md): what Quartermaster is, a 90-second quickstart, diagrams, addresses and
limitations. This page lists everything else.

## For judges
| Doc | What's in it |
|---|---|
| [EVIDENCE.md](EVIDENCE.md) | Deployments, 20 curated tx hashes and what each proves, every settled payment, gates, measurements, test counts, what's still missing |
| [evidence/G1-44005.md](evidence/G1-44005.md) | Gate G1 on Aevum: grant → redelegate → pay → blocked → trip → revoke |
| [evidence/G2-44005.md](evidence/G2-44005.md) | Gate G2: 3-level x402 payment to ZK-verified; replay rejected |
| [evidence/showcase-44005.md](evidence/showcase-44005.md) | Gate G3: the agent showcase, unattended, two passes, with the finance ledger |
| [evidence/redteam-44005.md](evidence/redteam-44005.md) | Red team on Aevum: 7 attacks, each blocked with a reverted tx |
| [evidence/redteam-440050.md](evidence/redteam-440050.md) | Red team on a local fork: all 9 cases, incl. relayer outage and RPC timeout mid-settle |
| [evidence/G4-44005.md](evidence/G4-44005.md) | Gate G4: landing page → settled payment in 14.4 s, nothing installed; screenshots |

## API reference
| Doc | Surface |
|---|---|
| [api/sdk.md](api/sdk.md) | `@quartermaster/sdk`: grants, redelegation, revocation, budgets, payee checks, paying, approvals, escrow |
| [api/facilitator.md](api/facilitator.md) | The public x402 v2 facilitator for Aevum: routes, error codes, idempotency, the pending flow, limits |
| [api/gateway.md](api/gateway.md) | The gateway HTTP API the console uses (tree, receipts, approvals, kill switches, sandbox, setup wizard) |
| [api/signer.md](api/signer.md) | The signer: the key vault, delegation and transaction policies, its loopback API and config |
| [api/mcp.md](api/mcp.md) | MCP server tools: `get_budget`, `list_vendors`, `pay_x402`, `delegate_budget`, `hire_agent`, `report` |
| [../packages/x402-aevum/README.md](../packages/x402-aevum/README.md) | `@quartermaster/x402-aevum`: x402 types, client builders, Hono paywall, facilitator core |
| [../packages/mcp/README.md](../packages/mcp/README.md) | MCP setup in Claude Code and Claude Desktop, full config |

## Building on Aevum
| Doc | What's in it |
|---|---|
| [AEVUM_REFERENCE.md](AEVUM_REFERENCE.md) | Verified chain facts: RPC, bundler, Shanghai quirks, deployed and missing contracts, standards cheat sheet |
| [DEPLOY.md](DEPLOY.md) | Running the stack: Docker Compose, Railway, Fly, Vercel, secrets, top-ups, monitoring, rotation, rollback |
| [../spikes/](../spikes/) | Spike code S1–S7: Kernel UserOps, delegation on Kernel, ERC-1271 EIP-3009, ERC-8004, zkEVM counters, indexer, agent runtime |
| [STARTER_KIT_README.md](STARTER_KIT_README.md) | The Aevum Starter Kit's original README (MIT, PQA Labs) |

## Decisions
| Doc | Decision |
|---|---|
| [adr/ADR-001-delegation-layer.md](adr/ADR-001-delegation-layer.md) | MetaMask Delegation Framework on Kernel v3.1; bundler path and fallback; own indexer |
| [adr/ADR-002-llm-provider.md](adr/ADR-002-llm-provider.md) | DeepSeek for the agents; strict tools; quarantined extractor |

## Security
| Doc | What's in it |
|---|---|
| [security/](security/) | Slither reports and the security checklist. The threat model is [../THREAT_MODEL.md](../THREAT_MODEL.md) |

## Licenses
| Doc | What's in it |
|---|---|
| [../NOTICE.md](../NOTICE.md) | Third-party dependencies and licenses |
