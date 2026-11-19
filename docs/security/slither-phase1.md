# Slither: Phase 1 contracts (2026-11-19)

`slither src --filter-paths "lib/|test/|script/|src/Checkout|src/mocks" --exclude-informational --exclude-optimization`
(slither-analyzer via pip, Foundry build, 76 detectors). 12 results → 3 fixed, 7 accepted, 2 gone with the fixes.

## Fixed
| Detector | Where | Fix |
|---|---|---|
| locked-ether | `KernelDelegationManager.onInstall/onUninstall` were `payable` with no way to withdraw | made non-payable (Kernel calls them with zero value) |
| missing-zero-check | `EngagementEscrow` constructor `token_` | reverts `BadTerms` on zero |
| reentrancy-events | `EngagementEscrow.fund` emitted after the token call | event before the call (the token is tUSD8; a failed authorization reverts everything) |
| uninitialized-local | `PurposeTagEnforcer.afterHook` | explicit zero initialisation (behaviour unchanged) |

## Accepted (by design)
| Detector | Where | Why it's fine |
|---|---|---|
| timestamp (×3) | escrow deadline / refund, payee-score max age | deadlines are hours/days; a sequencer's few-second timestamp skew doesn't matter |
| incorrect-equality | `VerifiedPayeeRegistry.isVerified`: `updatedAt == 0` | sentinel for "never refreshed", not a balance comparison |
| unused-return (×3) | `decodeSingle()` tuple members; `getValidationStatus` responseHash/tag | intentionally ignored fields |
