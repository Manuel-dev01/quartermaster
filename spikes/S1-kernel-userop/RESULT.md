# S1: Kernel v3.1 via the ZeroDev SDK, tUSD8 transfer UserOp through a bundler

**Decision: GO** on the fork and against QDay's real bundler (estimate). **One real UserOp on Aevum is pending**
(needs ~0.003 tQDAY + 0.001 tUSD8 from your keystore). Fallbacks verified: EOA → `EntryPoint.handleOps`
(S2/S5) and a self-hosted Alto (below).

## Fact change: the bundler URL
`https://bundler.qday.io` (in our reference doc) is **NXDOMAIN** (local DNS and 8.8.8.8). **`https://bundler.qday.info`
is live**: `eth_chainId` → `0xabe5` (44005), `eth_supportedEntryPoints` → `[0x0000000071727De22E5E9d8BAf0edAc6f37da032]`,
and it's **Rundler** (`rundler_maxPriorityFeePerGas` → `0x3b9ac9f9` = 999,999,993 wei; no `pimlico_*`/`zd_*`).
Behind Cloudflare; `GET /` is 403, JSON-RPC POST works, CORS `*`.

## What was tried (`src/userop.ts`)
`@zerodev/sdk` 5.5.12 + `@zerodev/ecdsa-validator` 5.4.9, `KERNEL_V3_1`, EntryPoint 0.7, **`useMetaFactory: false`**,
`factoryAddress` = the live Kernel v3.1 factory. Owner = a fresh in-memory key. One UserOp that deploys the account
(initCode) and calls `tUSD8.transfer`.

| Mode | Bundler | Result |
|---|---|---|
| `fork` | local **Alto** 0.0.21 on the 440050 fork (`scripts/run-alto-fork.sh`) | ✓ signed → submitted → sequenced in 4.2 s; `success=true`; account deployed; 0.001 tUSD8 delivered. **actualGasUsed 354,992**, cost 0.000355 tQDAY |
| `estimate` | **https://bundler.qday.info** (real Aevum) | ✓ counterfactual Kernel + factory initCode simulated and validated. preVerification **53,256** · verification **302,139** · call **27,046** (0-amount transfer, since the fresh account holds no tUSD8; with 0.001 the bundler correctly reports `ERC20: transfer amount exceeds balance`). 2.7 s, no spend |
| `aevum` | https://bundler.qday.info | **pending, run by you** (below) |

## Gotchas found
1. **Fees on a legacy-tx chain.** Alto in `--legacy-transactions` mode rejects UserOps with
   `maxPriorityFeePerGas != maxFeePerGas`. The client now pays one flat price ≥ `eth_gasPrice` and ≥ Rundler's
   `rundler_maxPriorityFeePerGas` (≈ 1 gwei). The ZeroDev default fee estimator calls `zd_getUserOperationGasPrice`,
   which QDay's Rundler doesn't serve, so pass `userOperation.estimateFeesPerGas` yourself.
2. `useMetaFactory: false` plus an explicit `factoryAddress` is all the SDK needs; no ZeroDev project id or paymaster.

## Run the real one
**Automated (2026-11-19):** `bash scripts/s1.sh` starts the client, funds the fresh Kernel from `qm-ops` and waits for the receipt. Manual equivalent:
```bash
cd spikes/S1-kernel-userop
pnpm userop aevum        # prints a fresh Kernel address and the two funding commands, then waits
# in a second terminal, the two cast sends it prints (0.003 tQDAY + 0.001 tUSD8 from qm-deployer)
```
It then sends the UserOp through `bundler.qday.info` and prints userOpHash, tx hash and explorer link. GO when
`success=true`. If the bundler rejects or stalls, the fallback (EOA `handleOps`) is already proven in S5.

## Real Aevum run (2026-11-19/20): QDay bundler doesn't land UserOps yet
| Attempt | Result |
|---|---|
| Counterfactual Kernel + factory initCode, via ZeroDev SDK → `bundler.qday.info` | estimate OK, **send rejected: "User Operation rejected with op code validation error"** (ERC-7562 rules during validation; the fork run used Alto with safe mode off, which is why it passed there). Kernel `0x9AcB…4a60` funded with 0.003 tQDAY + 0.001 tUSD8 and left undeployed. |
| Deployed Kernel (G1 treasury `0xC193…5A68`), no initCode, raw RPC (`src/debug-bundler.ts`, signed via `cast wallet sign`) | **accepted**: userOpHash `0xedb6cfbc…595e`; `eth_getUserOperationByHash` knows it, but it was **not bundled** (no receipt after several minutes) |

**Decision (updates ADR-001 §2):** until QDay's bundler bundles reliably, admin UserOps go through our relayer calling
`EntryPoint.handleOps` directly with explicit gas (proven on Aevum in G1: install executor, appoint guardian, revoke).
Accounts are created by a plain factory call. The bundler path stays behind a flag and is re-tested daily; the
question is in `docs/DISCORD_QUESTIONS.md`.
