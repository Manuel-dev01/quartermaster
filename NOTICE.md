# Third-party notices

Quartermaster is MIT licensed (see [LICENSE](LICENSE)). It is based on the **Aevum Starter Kit** (MIT, PQA Labs,
https://github.com/qday-io/aevum-starter-kit, commit `b3ee8af`): `contracts/` scaffolding, `packages/aevum`,
`apps/console` (the kit's `web/`), `examples/`, `tools/check-shanghai.mjs` (modified, header notes the change),
the `Makefile` and the CI workflow (adapted).

No third-party source is copied into this repository except the kit files above. Solidity libraries are git submodules
that keep their own LICENSE files; JavaScript packages are installed from npm.

## Starter kit's notice (kept as shipped)
Aevum Starter Kit builds on the projects below.

| Project | Version | License | Source |
|---|---|---|---|
| forge-std | v1.9.6 | MIT or Apache-2.0 | https://github.com/foundry-rs/forge-std |
| OpenZeppelin Contracts | v5.1.0 | MIT | https://github.com/OpenZeppelin/openzeppelin-contracts |
| next | 16.4.3 (kit); console now 16.4.5 | MIT | web |
| react, react-dom | 19.2.0 | MIT | web |
| @rainbow-me/rainbowkit | 2.2.11 | MIT | web |
| wagmi | 2.19.5 | MIT | web |
| @tanstack/react-query | 5.90.2 | MIT | web |
| viem | 2.57.12 | MIT | web, examples, packages/aevum |
| tsx | 4.23.15 | MIT | examples (dev) |
| typescript | 5.9.3 | Apache-2.0 | all (dev) |

## Added by Quartermaster

### Solidity (`contracts/lib`, git submodules)
| Project | Pin | License | Used for |
|---|---|---|---|
| MetaMask Delegation Framework | `b4b8c41` (DelegationManager 1.3.0) | MIT and Apache-2.0 | DelegationManager + caveat enforcers (ADR-001) |
| ↳ its OpenZeppelin Contracts | 5.0.2 (`105fa4e`) | MIT | framework's own pin |
| ↳ erc7579-implementation | `16138d1` | MIT | ModeLib / ExecutionLib |
| ↳ eth-infinitism account-abstraction | `7af70c8` (v0.7) | GPL-3.0 (interfaces) | `PackedUserOperation` / EntryPoint interfaces only |
| erc-8004-contracts | `b9e466c` | MIT per SPDX headers (README: CC0; SingletonFactory: CC0-1.0) | Identity / Reputation / Validation registries |
| OpenZeppelin Contracts + Contracts Upgradeable (npm, `contracts/package.json`) | 5.4.0 | MIT | only the ERC-8004 registries build against it (upstream's pin) |

### JavaScript (direct dependencies)
| Package | Version | License | Used in |
|---|---|---|---|
| openai | 7.60.0 | Apache-2.0 | services/agents, spikes/S7 (DeepSeek's OpenAI-compatible API, ADR-002) |
| zod | 4.6.7 | MIT | services/agents, packages/x402-aevum, services, spikes/S7 |
| hono, @hono/node-server | 4.13.19, latest | MIT | packages/x402-aevum, services |
| @modelcontextprotocol/sdk | 1.32.2 | MIT (transitive: json-schema-typed 8.0.2 BSD-2-Clause, zod-to-json-schema 3.25.2 ISC, rest MIT) | packages/mcp |
| tsx | 4.23.15 | MIT | services, packages/mcp (dev) |
| vitest | ^5.1.1 | MIT | tests (dev) |
| @zerodev/sdk | 5.5.12 | MIT | spikes/S1 |
| @zerodev/ecdsa-validator | 5.4.9 | MIT | spikes/S1 |
| @pimlico/alto | 0.0.21 | **GPL-3.0-or-later** | spikes/S1 dev tool only: a local bundler we run against the fork. Not linked into or shipped with Quartermaster |
| ponder | 0.18.8 | MIT | spikes/S6 (evaluated, not adopted) |
| hono | 4.13.19 | MIT | spikes/S6 (Ponder API) |
| @openzeppelin/contracts, @openzeppelin/contracts-upgradeable | 5.4.0 | MIT | spikes/S4 (build the ERC-8004 registries) |
| @types/node | ^22.10.0 | MIT | all (dev) |

### Tools (not dependencies)
Foundry (MIT/Apache-2.0), gitleaks (MIT), pnpm (MIT), Docker and Docker Compose (Apache-2.0).

### Container base images and CI actions (deploy/, .github/workflows/images.yml)
| Item | Version | License |
|---|---|---|
| node (Docker official image) | 22.23.4-bookworm-slim | MIT (Node.js); Debian packages under their own licenses |
| ghcr.io/foundry-rs/foundry | v1.7.1 | MIT / Apache-2.0 |
| docker/setup-buildx-action, docker/build-push-action | pinned in the workflow | Apache-2.0 |

Their own dependencies carry their own licenses. To list them all: `pnpm licenses list`.
