# S2: MetaMask Delegation Framework as a Kernel v3.1 executor

**Decision: GO**, with a 25-line adapter (`KernelDelegationManager`). Fallback (`QMDelegationManager`) not needed.

## What was tried
- Built `MetaMask/delegation-framework` @ `b4b8c41` (DelegationManager v1.3.0) with `evm_version = "shanghai"` (upstream default is `london`), solc 0.8.23, its own OpenZeppelin 5.0.2 pin.
- Opcode check with `tools/check-shanghai.mjs` on the full build: DelegationManager, DeleGatorCore, MultiSigDeleGator, **all 37 enforcers**, helpers.
- On `make fork` (`anvil --hardfork shanghai`, chain 440050, forked at Aevum block 3,345,398), against the **real deployed** Kernel v3.1 factory, implementation and ECDSA validator, and the real tUSD8:
  1. Confirmed the `executeFromExecutor` interface.
  2. Tried to install the stock DelegationManager as an ERC-7579 executor.
  3. Installed the adapter through a real UserOp (EOA → `EntryPoint.handleOps`).
  4. Signed the root delegation with the Kernel root validator via ERC-1271.
  5. Redeemed root → A → B (and root → A → B → C) moving tUSD8.
  6. Disabled the root through a UserOp and showed B and A both revert.
  7. Disabled the middle link and showed only the subtree dies.
- License check.

## Result
| Check | Result |
|---|---|
| Interface | `IDeleGatorCore.executeFromExecutor(bytes32,bytes)` and Kernel's `executeFromExecutor(ExecMode,bytes)` share selector **`0xd691c964`**; both return `bytes[]`. Kernel's only gate is "msg.sender is an installed executor". ✓ |
| Stock DM as executor | **Reverts.** Kernel's `installModule(2, …)` calls `executor.onInstall(bytes)` (`0x6d61fe70`) and the selector-install path calls `isModuleType(2)`; the stock DM has neither and no fallback ("unrecognized function selector 0x6d61fe70… no fallback function"). |
| Fix | `src/KernelDelegationManager.sol` inherits `DelegationManager` unchanged and adds no-op `onInstall`, `onUninstall`, `isModuleType(2)`, `isInitialized`. No state, no new authority. Installs fine. ✓ |
| ERC-1271 root signature | Kernel wraps the hash in its own EIP-712 domain (`"Kernel"`, `"0.3.1"`, verifyingContract = account; type hash `0x1547…9c83`), then the ECDSA validator checks the owner. Signature = `0x00` (root) ‖ r ‖ s ‖ v. Valid: `0x1626ba7e`; non-owner: `0xffffffff`. ✓ |
| Root → A → B redemption | 1 tUSD8 moved from treasury to vendor. ✓ |
| Attenuation | Child cap 2 under parent cap 10: 1.5 + 0.6 reverts `ERC20TransferAmountEnforcer:allowance-exceeded`. Non-delegate redeemer reverts. Expired child link reverts `TimestampEnforcer:expired-delegation`. Wrong method / target revert at the root's AllowedMethods / AllowedTargets. ✓ |
| Cascade revoke | Treasury `disableDelegation(root)` via UserOp → B's redemption **and** A's direct use revert `CannotUseADisabledDelegation()`. Disabling A→B kills only B; A still pays. ✓ |
| Opcode check | Full framework build: **90 bytecode blobs / 55 source files Shanghai-safe**. S2 build: 16 blobs / 9 files ✓ |
| License | Dual **MIT and Apache-2.0** (`LICENSE-MIT.md`, `LICENSE-APACHE2.md`; SPDX `MIT AND Apache-2.0`). Compatible with our MIT. ✓ |

**Tests:** `forge test --fork-url http://127.0.0.1:8555` → 12/12 pass (`test/S2.t.sol`).

## Gas (forge, forked state, excludes the 21k base + calldata)
| Operation | Gas |
|---|---:|
| `installModule(executor)` UserOp via `handleOps` | 179,777 |
| redeem 2-link chain (root → A → B), 6 caveats | 269,322 |
| redeem 3-link chain (root → A → B → C), 8 caveats | 368,010 |
| `disableDelegation(root)` UserOp | 149,675 |

Full-tx numbers from a real node are in S5 (3-link redemption: 404,543 gas on the fork node).

## Findings worth filing upstream / with QDay
1. **The stock MetaMask DelegationManager can't be installed as an ERC-7579 executor on Kernel v3.1** (no `onInstall`). Worth an issue to MetaMask, and a note in QDay's AA docs.
2. **Kit `tools/check-shanghai.mjs` false positives.** It reported TSTORE in DelegationManager's creation code (trailing data after the embedded runtime, read as opcodes) and TLOAD in the ERC-8004 IdentityRegistry (via-IR data section after INVALID). Fixed here: walk only init code for creation blobs, skip unreachable bytes until the next JUMPDEST, and gate on the compiled `evmVersion`. A negative control (real TSTORE/MCOPY, cancun) is still caught. File as an issue + PR to `qday-io/aevum-starter-kit`.

## Trust assumptions to document
`DelegationManager` is `Ownable2Step` + `Pausable`: its owner can pause **all** redemptions (a third kill switch, and a trust assumption). We deploy our own instance, so the owner is ours; README must say so.

## Fallback (not triggered)
`QMDelegationManager`, a minimal ERC-7710 implementation with the same semantics (~400 LOC).
