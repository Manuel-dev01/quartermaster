# Draft issues for QDay (the owner files these)

Findings from building Quartermaster on Aevum testnet (chain 44005), written as issue drafts with repro steps. Nothing
here has been filed. Suggested homes: `qday-io/aevum-starter-kit` issues for the kit and docs items, QDay's bundler repo
(their Rundler fork) for the bundler items, and the Builder Challenge Discord help channel for the chain and faucet
items, linking back to the filed issues.

Before filing: make the repo public so the links resolve, and re-run each repro the same day (the bundler may have
changed since 20 Nov).

| # | Title | Component | Severity for builders |
|---:|---|---|---|
| 1 | Bundler rejects Kernel v3.1 UserOps with factory initCode: "op code validation error" | Bundler | High: counterfactual smart accounts can't be created through the bundler |
| 2 | Bundler accepts a UserOp from a deployed Kernel but never bundles it | Bundler | High: no UserOp lands at all |
| 3 | `eth_estimateGas` under-sizes `EntryPoint.handleOps` → `AA95 out of gas` | RPC / docs | Medium: every self-relayer hits it |
| 4 | Blockscout contract verification doesn't work | Explorer | Medium: judges and users can't read sources |
| 5 | `zkevm_estimateCounters` crashes ("method handler crashed") | RPC | Medium: no way to preflight counter limits |
| 6 | Faucet: web claim blocked by the bot check; Discord faucet is once per account | Faucet | Medium: blocks testing for micro-payment apps |
| 7 | `eth_estimateGas` rejects a state-override argument that `eth_call` accepts | RPC | Low (feature request) |
| 8 | Starter kit `tools/check-shanghai.mjs` reports false TSTORE/TLOAD hits on third-party bytecode | Starter kit | Low (we have a fix to offer as a PR) |
| 9 | Docs: Kernel meta-factory isn't deployed; Starter Guide lists `wss://`; `bundler.qday.io` is NXDOMAIN | Docs | Low |
| 10 | Bundler fee estimation: no `pimlico_*`/`zd_*` gas-price methods, and legacy-only fees | Bundler / docs | Low |

A separate upstream note for MetaMask (not QDay) is at the end.

---

## 1. Bundler rejects Kernel v3.1 UserOps with factory initCode: "op code validation error"

**Where:** `https://bundler.qday.info` (Rundler, `eth_chainId` 0xabe5, EntryPoint v0.7
`0x0000000071727De22E5E9d8BAf0edAc6f37da032`).

**What happens:** a UserOp that deploys a Kernel v3.1 account through the live factory
(`0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419`, ECDSA validator `0x845ADb2C711129d4f3966735eD98a9F09fC4cE57`) and calls
`tUSD8.transfer` is estimated fine (`eth_estimateUserOperationGas`: preVerification 53,256, verification 302,139,
call 27,046), but `eth_sendUserOperation` answers **"User Operation rejected with op code validation error"**.

**Expected:** accepted and bundled. The same op lands through a local Alto bundler against a fork of Aevum
(`actualGasUsed` 354,992) with safe mode off, which suggests an ERC-7562 opcode or storage rule in the factory/Kernel
init path that the bundler enforces. If that's intended, please document which rule fires and whether the Kernel v3.1
factory is staked or allowlisted.

**Repro** (from our repo, `spikes/S1-kernel-userop`):
```bash
pnpm install
cd spikes/S1-kernel-userop
pnpm userop estimate     # counterfactual Kernel + initCode: estimate succeeds, nothing is sent
pnpm userop aevum        # prints a fresh Kernel address and the funding commands; fund it with ~0.003 tQDAY and
                         # 0.001 tUSD8, then it sends the UserOp → "op code validation error"
```
Setup: `@zerodev/sdk` 5.5.12, `@zerodev/ecdsa-validator` 5.4.9, `KERNEL_V3_1`, EntryPoint 0.7, `useMetaFactory: false`,
`factoryAddress` = the live factory, fees `maxFeePerGas == maxPriorityFeePerGas` ≥ `eth_gasPrice` and ≥
`rundler_maxPriorityFeePerGas`. A funded, undeployed Kernel from our run: `0x9AcB…4a60`
(full details: [`spikes/S1-kernel-userop/RESULT.md`](../../spikes/S1-kernel-userop/RESULT.md)).

**Workaround we use:** create the account with a direct factory call, and relay UserOps ourselves with
`EntryPoint.handleOps` from an EOA.

## 2. Bundler accepts a UserOp from a deployed Kernel but never bundles it

**What happens:** a UserOp from an **already deployed** Kernel v3.1 (no initCode), signed by its ECDSA owner, is
accepted by `eth_sendUserOperation` (userOpHash
`0xedb6cfbc8c0a93d70cec21a552d209bb51dd2a7e7188230928b9aa184088595e`, sender `0xC19314F353a846E5E3332c69B596CC7731295A68`,
19–20 Nov 2026). `eth_getUserOperationByHash` returns it, but it is **never included**: no
`eth_getUserOperationReceipt` after several minutes, no bundle tx on the explorer.

**Expected:** bundled within a few blocks, or an error explaining why not (e.g. the bundler's executor EOA is
unfunded, or bundling is disabled).

**Repro:**
```bash
cd spikes/S1-kernel-userop
SIGN_CMD="cast wallet sign --no-hash {hash} --keystore <owner keystore> --password-file <pw file>" \
  npx tsx src/debug-bundler.ts <deployed kernel> <owner address>
# then poll: {"method":"eth_getUserOperationReceipt","params":["<userOpHash>"]} → null indefinitely
```
The same signed op, wrapped in `EntryPoint.handleOps` and sent from an EOA with explicit gas, succeeds; that's how
every treasury UserOp in our evidence landed, e.g. the executor install
[0xa1cccdda…](https://explorer-test.qday.info/tx/0xa1cccdda15b937b4f7a7a6ffee78d6e8d9ecb749f699582e2dc1d89574c37a75).

**Question:** is the bundler's executor funded and is bundling enabled on 44005? What are the rate limits?

## 3. `eth_estimateGas` under-sizes `EntryPoint.handleOps` → `AA95 out of gas`

**What happens:** `eth_estimateGas` for an `EntryPoint.handleOps([op], beneficiary)` tx returned ~267k gas. Sent with
that limit, the tx reverted with **`AA95 out of gas`**: the outer gas has to cover the op's declared
`verificationGasLimit + callGasLimit + preVerificationGas` plus EntryPoint overhead, which estimation doesn't account
for.

**Why it matters:** anyone self-relaying while the bundler doesn't bundle (issue 2) hits this.

**Repro:** build any Kernel v3.1 UserOp with `verificationGasLimit = callGasLimit = 250_000`, then
```bash
cast estimate 0x0000000071727De22E5E9d8BAf0edAc6f37da032 "handleOps(...)" <op> <beneficiary> --rpc-url https://rpc-test.qday.info
cast send … --gas-limit <that estimate> --legacy   # → reverts AA95
cast send … --gas-limit 1000000 --legacy           # → succeeds
```
Our script: [`spikes/S5-aevum-counters/script/S5Aevum.s.sol`](../../spikes/S5-aevum-counters) (`handleOps{gas: 1_000_000}`).

**Ask:** a note in the docs ("set the outer gas ≥ the sum of the op's limits + ~50k"), or estimation that simulates
the inner call with its declared limits.

## 4. Blockscout contract verification doesn't work

**What happens:** the starter kit already notes that the explorer's verifier is broken; it still was during our build
window (16 Nov – 1 Dec 2026), so none of our contracts are verified on https://explorer-test.qday.info.

**Repro** (any contract; ours are at the addresses in [`deployments/44005.json`](../../deployments/44005.json)):
```bash
cd contracts
forge verify-contract 0x6CB3A2d7E9F05584Bf0aF3136fA714a023D23f70 src/breaker/BreakerRegistry.sol:BreakerRegistry \
  --verifier blockscout --verifier-url https://explorer-test.qday.info/api/ --chain 44005
```
_Owner: paste the exact error you get today before filing._

**Ask:** an ETA, and whether Sourcify (or publishing sources at a commit) is acceptable meanwhile.

## 5. `zkevm_estimateCounters` crashes

**Repro:**
```bash
curl -s https://rpc-test.qday.info -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"zkevm_estimateCounters","params":[{"from":"0xa476C4993ece89A951430bCbAff4f81cf51EaBD7","to":"0x456569838f1d43009A91ebA4263147Afd7233483","data":"0x18160ddd"}]}'
# → error "method handler crashed"
```
**Why it matters:** Aevum is a CDK validium; heavy transactions can be rejected for zkEVM counters, and builders have
no way to check before sending. We measured instead: a 3-link ERC-7710 redemption (~630k gas), a 4-link one (~885k)
and a WOTS+ verify (379k) were all sequenced; a 10,000-iteration keccak loop ran out of its 2.5M gas limit (gas, not
counters) ([S5](../../spikes/S5-aevum-counters/RESULT.md)).

**Ask:** fix the method, or publish the counter limits builders should design under.

## 6. Faucet: web claim blocked by the bot check; Discord faucet is once per account

**What happens:**
- The web faucet (`https://faucet.qday.info`, 5 tQDAY per 24 h) fails at its bot check for us: the claim doesn't go
  through, so the daily top-up path isn't usable. _Owner: add the browser, what the check shows and the exact error._
- The Discord `/faucet` gives 1 tQDAY + 5 tUSD8 **once per account**.

**Why it matters:** apps built around agent micro-payments (our facilitator's relayer spends ~0.00063 tQDAY per
settlement, a 1,000-payment soak ~0.63 tQDAY plus the tUSD8 moved) run dry quickly, and judging asks for activity on
Aevum.

**Ask:** a working web claim (or an alternative to the bot check for builders), and a tUSD8 / tQDAY grant path for
Builder Challenge teams (we asked for ~200 tUSD8 on day 0, [DISCORD_QUESTIONS.md](../DISCORD_QUESTIONS.md)).

## 7. `eth_estimateGas` rejects a state-override argument that `eth_call` accepts

`eth_call` on `rpc-test.qday.info` accepts a third state-override argument (code injection works and matches a local
fork byte for byte). `eth_estimateGas` with the same argument fails: "too many arguments, want at most 2".
```bash
curl -s https://rpc-test.qday.info -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_estimateGas","params":[{"to":"0x1111111111111111111111111111111111111111","data":"0x"},"latest",{"0x1111111111111111111111111111111111111111":{"code":"0x00"}}]}'
```
Low priority; useful for facilitators and bundlers that simulate before deploying code.

## 8. Starter kit: `check-shanghai.mjs` false positives on third-party bytecode

`tools/check-shanghai.mjs` walks the whole deployed bytecode, so it reports TSTORE/TLOAD/MCOPY "hits" in data that
isn't code: metadata and constructor args appended after the runtime, and data sections from via-IR builds. It
flagged clean MetaMask Delegation Framework and ERC-8004 builds. Our copy skips non-code regions and also checks the
compiled `evmVersion` ([`tools/check-shanghai.mjs`](../../tools/check-shanghai.mjs), header notes the change).
**Offer:** a PR to the kit with the fix and a test case.

## 9. Docs corrections
- The Kernel v3.1 **meta-factory** (`0xd703aaE79538628d27099B8c4f621bE4CCd142d5`) isn't deployed, so the ZeroDev SDK's
  default path fails; builders need `useMetaFactory: false` and the factory address. Worth a line in the kit's FAQ.
- The Starter Guide lists `wss://rpc-test.qday.info`, but there's no WebSocket (the kit itself says HTTPS only).
- `bundler.qday.io` doesn't resolve (NXDOMAIN on 16 Nov); `bundler.qday.info` is the live one. Please confirm the
  official URL in the docs.

## 10. Bundler fee estimation
QDay's Rundler serves `rundler_maxPriorityFeePerGas` (999,999,993 wei) but none of the `pimlico_*` / `zd_*` gas-price
methods the ZeroDev SDK calls by default, and Aevum expects legacy-style pricing
(`maxFeePerGas == maxPriorityFeePerGas` ≥ `eth_gasPrice`). A short "using the bundler with ZeroDev / permissionless"
snippet would save every team the same afternoon. Our working fee function: `spikes/S1-kernel-userop/src/userop.ts`.

---

## Upstream (MetaMask Delegation Framework, not QDay)
**The stock `DelegationManager` can't be installed as an ERC-7579 executor** on Kernel v3.1: Kernel calls
`onInstall(bytes)` and `isModuleType(2)`, which it doesn't implement and has no fallback for, so `installModule`
reverts. Four stateless no-ops fix it ([`KernelDelegationManager.sol`](../../contracts/src/delegation/KernelDelegationManager.sol),
test in `spikes/S2-delegation-kernel`). Suggested for `MetaMask/delegation-framework` issues (ADR-001 lists it as a
to-do).
