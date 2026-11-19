# S4: ERC-8004 registries built for Shanghai

**Decision: GO.** Fallback (minimal identity registry) not needed.

## What was tried
- `erc-8004/erc-8004-contracts` @ `b9e466c` (2026-08-15), added as submodule `contracts/lib/erc-8004-contracts`. Built with Foundry using upstream's own compiler settings (solc 0.8.24, `evmVersion: shanghai`, viaIR, 200 runs) and OpenZeppelin 5.4.0 (`npm install` in this folder).
- Deployed Identity, Reputation and Validation exactly the upstream way: ERC-1967 proxy → minimal UUPS bootstrap → `upgradeToAndCall(realImpl, initialize…)`.
- Registered a vendor, bound its payout wallet with an EIP-712 proof (EOA) and with an ERC-1271 proof from a **real Kernel v3.1 account** (fork), transferred the agent NFT, gave feedback, ran a validation request/response.

## Result
| Check | Result |
|---|---|
| Build + opcode check | 34 bytecode blobs / 37 source files Shanghai-safe (after fixing the checker's data-section false positive, see S2 findings) ✓ |
| Deploy via proxy bootstrap | ✓ with `HardhatMinimalUUPS` (owner = `msg.sender`). **Don't use `MinimalUUPS`**: it hard-codes owner `0x5472…2603` (the ERC-8004 team's deployer), so we could never upgrade our proxies. **Don't deploy the proxies through the Arachnid CREATE2 factory either**: `msg.sender` would be the factory and it would own them. Deploy proxies by plain CREATE from our deployer (or a deploy contract that transfers ownership). |
| `register(agentURI)` | ✓ agentWallet defaults to the registrant |
| `setAgentWallet` (EIP-712, EOA) | ✓; wrong signer reverts; non-owner caller reverts `Not authorized` |
| `setAgentWallet` (ERC-1271, Kernel v3.1 wallet) | ✓ |
| Wallet cleared on NFT transfer | ✓ (`getAgentWallet` → 0) |
| Reputation `giveFeedback` / `getSummary` | ✓; self-feedback refused |
| Validation request → response | ✓ only the named validator can respond |
| License | Solidity sources SPDX **MIT** (SingletonFactory CC0-1.0); README says CC0; `package.json` says ISC. All permissive. We record "MIT (per SPDX headers)" in NOTICE.md. |

**Tests:** `forge test --fork-url http://127.0.0.1:8555` → 6/6 pass.

## Gas
| Operation | Gas |
|---|---:|
| `register(agentURI)` | 133,079 |
| `setAgentWallet` (EIP-712 EOA proof) | 17,121 |
| `setAgentWallet` (Kernel ERC-1271 proof) | 21,889 |
| `validationResponse` | 87,372 |
| `getSummary` with 1 / 10 / 30 / 90 feedback entries | 16,849 / 32,004 / 74,576 / 202,328 |

## Implication for `VerifiedPayeeEnforcer` (Phase 1)
`getSummary` is **O(number of feedback entries)** with string hashing per entry: about 2k gas per entry and unbounded. Calling it inside every redemption is a griefing and ZK-counter risk (anyone can pile feedback onto a vendor, though only trusted reviewers are counted, every entry from a listed reviewer is still iterated). Plan:
- The enforcer checks `getAgentWallet(agentId) == payee` (cheap, O(1)) on-chain.
- The reputation threshold is applied off-chain by a keeper that maintains a **verified-payee snapshot** (Merkle root or a small `PayeeRegistry` mapping), refreshed when feedback changes. The enforcer reads the snapshot, or verifies a Merkle proof passed in caveat `args`.
- The allowlist-Merkle path stays the second mode, as planned.
