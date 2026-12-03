# Slither and contract review: Phase 5 (2026-12-01)

Scope: everything in `contracts/src` at the Phase 5 working tree (Phase 1 contracts, plus the Phase 2 escrow fix that a
bare ERC-8004 validation request is not an answer, plus the QM-01 fix below). Tool: slither-analyzer 0.11.6 (pip),
Foundry 1.7.1 build, solc 0.8.23, `evm_version = shanghai`.

## How it was run

crytic-compile runs `forge clean` before it builds, which also deletes `out/erc8004`, the registry artifacts that the
tests load by path. So build first and point Slither at the existing build info:

```bash
cd contracts
forge build --build-info
slither . --foundry-ignore-compile \
  --filter-paths "lib/|test/|script/|node_modules/|src/Checkout|src/mocks" \
  --exclude-informational --exclude-optimization          # the Phase 1 command: 76 detectors
FOUNDRY_PROFILE=erc8004 forge build                        # only needed if out/erc8004 was cleaned
```

A second run with every detector and without the Checkout and mocks filter returned 28 results. The extra ones are
naming-convention (the framework's `_terms`/`_args` parameter style), `MockUSD8` (test-only, never deployed) and the
kit's `Checkout.sol` sample (never deployed). None of them affect anything deployed.

## Results: 6, none new

| # | Detector | Where | Status |
|---|---|---|---|
| 1 | incorrect-equality | `VerifiedPayeeRegistry.isVerified`: `s.updatedAt == 0` | Accepted (Phase 1). It's a "never refreshed" sentinel, not a balance comparison. |
| 2 | unused-return | `PurposeTagEnforcer.afterHook`: `decodeSingle()` value | Accepted (Phase 1). Only the target and calldata matter here. |
| 3 | unused-return | `VerifiedPayeeEnforcer.payeeOf`: `decodeSingle()` target and value | Accepted (Phase 1). The target is pinned by `AllowedTargetsEnforcer` and the value by `ValueLteEnforcer` on the same root. |
| 4 | timestamp | `EngagementEscrow.fund`: `deadline <= block.timestamp` | Accepted (Phase 1). Deadlines are hours or days, and the sequencer's clock skew is seconds. |
| 5 | timestamp | `EngagementEscrow.refund`: deadline comparison | Accepted, as for #4. |
| 6 | timestamp | `VerifiedPayeeRegistry.isVerified`: `maxAge` | Accepted, as for #4. |

The Phase 1 `unused-return` on `getValidationStatus` is gone: the Phase 2 escrow fix now reads every field.
Restricted to medium and high (`--exclude-low`), only #1–#3 remain, and they're the same accepted items.

**ERC-8004 registries** (`lib/erc-8004-contracts` @ `b9e466c`, upstream and unmodified, profile `erc8004`): Slither
0.11.6 crashes while parsing them (`AssertionError: Contract OZProxy.ERC1967Proxy not found`). This is its known problem
with aliased imports (`import {ERC1967Proxy as OZProxy}`), so we could not analyse them. We treat them as third-party
code. Their admin powers are covered in THREAT_MODEL.md §9.

## Manual review findings (beyond Slither)

| Id | Severity | Contract | Finding | Status |
|---|---|---|---|---|
| **QM-01** | Medium | `EngagementEscrow.refund` | Once the deadline had passed, anyone could refund an engagement **that the agreed validator had already passed**. Nothing told `refund` apart from the unanswered case, so the buyer, or anyone, could race the provider's permissionless `release`, and the provider lost a fee it had earned. | **Fixed in source.** `refund` now reverts `NotRefundable` once the validator answered ≥ `minResponse`, so passed work can only be released. Tests: `test/unit/SecurityPhase5.t.sol` `test_QM01_passedWorkIsNeverRefundable_evenAfterDeadline`, `testFuzz_QM01_refundRule`; the 11 existing escrow unit tests and I7 still pass. |
| QM-02 | Low (design) | `CircuitBreakerEnforcer` / `BreakerRegistry` | `quarantineAgent(X)` takes effect only through breaker caveats on links that X **delegated**, and on the root as redeemer. Someone holding X's stolen key can sign a breaker-less redelegation of their own and keep paying, though always within the ancestors' caps and payee rules. Tripping or disabling the **honest parent link that granted X its authority** stops every such branch. | Documented (THREAT_MODEL.md §1). Test `test_QM02_compromisedKey_quarantineBypassed_tripParentLinkStops`. Off-chain recommendation: when the watchtower acts against a key it doesn't trust, it should trip the parent→offender link, not only quarantine. |
| QM-04 | Low–Medium (design) | x402 `erc7710` payment leaf (SDK, not a contract) | The payment leaf binds the facilitator (Redeemer), the amount (ERC20TransferAmount cap) and single use (LimitedCalls 1), but **not `payTo`**. Whoever holds the leaf before it settles can redeem it to any other **verified** payee for the same amount. That's the facilitator, or anything that sees the header. | Documented (THREAT_MODEL.md §4). Fix: add the stock `AllowedCalldataEnforcer` (MetaMask framework; this needs a deploy, which is a broadcast) to the leaf, pinning calldata bytes 4..36 to `payTo`. |
| — | Info | `VerifiedPayeeRegistry._normalise` | `10 ** decimals` would overflow when `decimals > 77`. | Not reachable: ERC-8004 v1 `giveFeedback` requires `valueDecimals <= 18`. |
| — | Info | `EngagementEscrow` | If tUSD8 blacklists the payee, a passed engagement can't be released, and since QM-01 it can't be refunded either. | Accepted: the testnet token's blacklister is QDay. Documented. |
| — | Info | `KernelDelegationManager` owner | It can `pause()`, which only stops things (`test_adminPause_onlyStops`). Since 2026-12-01 the owner is the treasury Kernel (a CFO UserOp), as for the VerifiedPayeeRegistry and the ERC-8004 proxies; previously it was the hot qm-ops keystore. | Documented (THREAT_MODEL.md §9). |

### Does QM-01 need a redeploy?

Yes, for the fix to take effect on chain. The live escrow `0x96A44Cc7fe66200B4FD4B4aF9D872D84D0012fb5` (deployed from
`811dc5c`) keeps the old `refund`. **Recommendation: document it, don't redeploy before judging.** In practice the
exposure is small:
- `services/agents/src/agents/hiring.ts` calls `release` as soon as the validator answers.
- Validation, release and refund all happen within one showcase run, and deadlines are hours away.
- Escrowed amounts are 0.03 tUSD8.

To redeploy later:
1. Run `script/DeployERC8004.s.sol`. CREATE2 gives a new address, because the creation code changed.
2. Update `deployments/44005.json` and the gateway, agents and SDK configuration.
3. Record the new address and its deploy tx.

Nothing else depends on the escrow's address. The Phase 1 contracts are unchanged, and so are their CREATE2 addresses.

## Other contract checks (Phase 5)

| Check | Result |
|---|---|
| Unit, fuzz and invariant suite, local (`forge test --no-match-path 'test/fork/*'`) | **66/66** (37 unit + fuzz, 7 invariant, ERC-8004 integration, Checkout) |
| Invariants I1–I7 at **100,000 runs** × depth 64 (`FOUNDRY_PROFILE=deep forge test --match-path "test/invariant/*"`) | **7/7 PASS**: 100,000 runs, 6.4M calls each, 0 failures (CHECKLIST.md C3) |
| Shanghai opcode check (`tools/check-shanghai.mjs`) | `contracts/out`: 78 bytecode blobs from 64 source files are Shanghai-safe. `contracts/out/erc8004`: 36 blobs from 38 files are Shanghai-safe. |
