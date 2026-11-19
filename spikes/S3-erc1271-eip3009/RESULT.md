# S3: Kernel v3.1 ERC-1271 signatures for tUSD8 EIP-3009 (bytes overloads)

**Decision: GO.** Fallback (fund escrow via redemption) not needed.

## What was tried
On `make fork` (chain 440050) against the real tUSD8 (FiatToken v2.2) and a real Kernel v3.1 account (deployed through the live factory):
- `transferWithAuthorization(from, to, value, validAfter, validBefore, nonce, bytes signature)` with the Kernel as payer and a relayer submitting.
- `receiveWithAuthorization(…, bytes signature)` into a minimal `EscrowFunder` contract (the payee pulls; stand-in for `EngagementEscrow`).
- Negative cases: replay, non-owner signer, a signature made for a sibling Kernel, relayer front-running `receiveWithAuthorization`.
- EOA payer through the same bytes overload.

## Result
| Case | Result |
|---|---|
| Kernel payer, `transferWithAuthorization(bytes)` | ✓ moved 0.25 tUSD8; `authorizationState` → true |
| Replay of the same authorization | ✓ reverts `FiatTokenV2: authorization is used or canceled`. **The nonce is the on-chain idempotency key.** |
| Kernel payer, `receiveWithAuthorization(bytes)` via `EscrowFunder.fund` | ✓ 3 tUSD8 held by the escrow |
| Relayer calls `receiveWithAuthorization` directly | ✓ reverts `FiatTokenV2: caller must be the payee` (no front-running into a plain transfer) |
| Non-owner signature | ✓ reverts `FiatTokenV2: invalid signature` |
| Owner's signature for Kernel A replayed as Kernel B | ✓ reverts `invalid signature` (Kernel binds the account in its wrapper domain) |
| EOA payer, bytes overload | ✓ |

Signature recipe for a Kernel payer: `digest = EIP-712(tUSD8 domain: name "tUSD8", version "2", chainId, token)`, then the owner signs **Kernel's wrapped hash** of that digest (see S2) and prefixes `0x00`. FiatToken calls `isValidSignature(digest, sig)` on the Kernel.

**Tests:** `forge test --fork-url http://127.0.0.1:8555` → 5/5 pass. Opcode check: Shanghai-safe.

## Gas (forge, excludes 21k base + calldata)
| Operation | Gas |
|---|---:|
| `transferWithAuthorization(bytes)`, Kernel payer | 75,171 |
| `transferWithAuthorization(bytes)`, EOA payer | 65,497 |
| `receiveWithAuthorization(bytes)`, Kernel payer, via `EscrowFunder.fund` | 116,710 |

## Implications
- `exact/eip3009` in our facilitator supports smart-account payers natively; no Permit2 needed.
- `EngagementEscrow` funds via `receiveWithAuthorization` exactly as planned.
- Domain note: on the 440050 fork the tUSD8 domain separator uses the fork's chain id (FiatToken v2.2 computes it at call time), so signatures never cross between fork and testnet.
