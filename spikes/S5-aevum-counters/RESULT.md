# S5: gas and zkEVM-counter acceptance on real Aevum

**Decision: PENDING the real-chain run** (it needs your keystore). Everything up to the broadcast is verified:
the exact script ran end to end on `make fork` (17/17 txs status 1 on the anvil node, `--hardfork shanghai`), and
Aevum's own node executed the keccak probe through `eth_call`.

Provisional call: **GO for the redemption path** (404k gas; by our estimate a few dozen keccaks); **WOTS+ (~500–1,000 keccaks) is the
real question** and the run decides the PQ stretch.

## What the script does (`script/S5Aevum.s.sol`)
One run from your broadcaster account (it plays CFO / Kernel owner and the leaf redeemer):
1. Deploy `KernelDelegationManager` (S2 adapter) + 6 stock enforcers + `KeccakLoop` + `WotsVerifier`.
2. Create a Kernel v3.1 treasury through the live factory; fund it with 0.05 tUSD8 and 0.01 tQDAY (UserOp gas).
3. UserOp via `EntryPoint.handleOps` from the EOA (no bundler): install the manager as executor.
4. Redeem a **3-link chain** treasury → A → X → you, moving 0.001 tUSD8. A and X are random keys that exist only in
   the script's memory and only sign off-chain.
5. UserOp: `disableDelegation(root)`; write the calldata of the now-doomed redemption to `results/s5-44005.json`.
6. `KeccakLoop.run(1000)` and one WOTS+ `verifyAndSeal` (average-case message).

## Fork dry run (anvil node, chain 440050), gas per tx
| # | Step | Gas used |
|---|---|---:|
| 1 | deploy KernelDelegationManager | 2,640,769 |
| 2–7 | deploy 6 enforcers | 319,053 – 492,671 each |
| 8–9 | deploy KeccakLoop / WotsVerifier | 131,623 / 311,329 |
| 10 | Kernel v3.1 `createAccount` (factory) | 174,155 |
| 13 | `installModule(executor)` UserOp | 182,853 |
| **14** | **`redeemDelegations` (3-link chain, 8 caveats)** | **404,543** |
| 15 | `disableDelegation(root)` UserOp | 194,852 |
| 16 | `KeccakLoop.run(1000)` | 233,188 |
| 17 | WOTS+ `verifyAndSeal` | 360,821 |
| — | blocked redemption after revoke (forced send) | 118,820, **status 0**, `CannotUseADisabledDelegation()` |

Script total ≈ 10.97M gas ≈ **0.011 tQDAY** at 1 gwei. Local unit numbers (`forge test`): keccak loop 100 / 1,000 /
2,500 / 5,000 → 47k / 191k / 502k / 1.10M gas; WOTS+ verify average 328k, worst case (≈1,006 keccaks) 513k.

## Real-node execution without spending
`eth_call` with a **state override** (code injected at a fresh address) works on `rpc-test.qday.info`: `run(1000)` and
`run(5000)` both returned results byte-identical to the local fork. That proves cdk-erigon executes the probe; it does
**not** prove sequencer counter acceptance (counters are enforced at sequencing). `eth_estimateGas` rejects override
params ("too many arguments, want at most 2"); `zkevm_estimateCounters` crashes (known).

## Bug found while preparing it
`eth_estimateGas` under-sizes `EntryPoint.handleOps`: the estimated tx (267k gas) reverted on the node with
**`AA95 out of gas`**, because the tx gas must cover the UserOp's declared limits. The script now sends
`handleOps{gas: 1_000_000}` with tighter op limits (250k / 250k). The facilitator and any direct-`handleOps` relayer
need the same rule: tx gas ≥ verificationGasLimit + callGasLimit + preVerificationGas + overhead.

## Run it on Aevum
**Automated (2026-11-19):** `bash scripts/s5.sh aevum` does all of the below from the `qm-ops` testnet keystore (also part of `bash scripts/onchain-all.sh`). Manual equivalent:
Needs a keystore `qm-deployer` with ≥ 0.05 tUSD8 and ≥ 0.03 tQDAY.
```bash
cd spikes/S5-aevum-counters
DEPLOYER=$(cast wallet address --account qm-deployer)
forge script script/S5Aevum.s.sol --rpc-url https://rpc-test.qday.info --broadcast --legacy --slow \
  --account qm-deployer --sender $DEPLOYER --timeout 180
node report.mjs 44005                        # markdown gas table with explorer links → paste below / DEVLOG
# On-chain proof that revocation blocks the chain (a deliberately reverted tx):
cast send $(jq -r .delegationManager results/s5-44005.json) $(jq -r .blockedRedeemCalldata results/s5-44005.json) \
  --gas-limit 600000 --legacy --rpc-url https://rpc-test.qday.info --account qm-deployer
# Counter ceiling probes (each is one tx; if one never gets mined, that size is over the limit — stop there):
for n in 2500 5000 10000; do cast send $(jq -r .keccakLoop results/s5-44005.json) "run(uint256)" $n \
  --gas-limit 2500000 --legacy --rpc-url https://rpc-test.qday.info --account qm-deployer --timeout 120 || break; done
git add -f broadcast/S5Aevum.s.sol/44005/run-latest.json results/s5-44005.json
```
**GO** if steps 14, 16 and 17 are mined with status 1. If the WOTS+ tx is dropped or never mined (OOC), drop the
Q-Seal stretch and keep enforcers light; the redemption path hashes far less (by our estimate a few dozen keccaks).

## Aevum results
_To be filled from `node report.mjs 44005` after your run._
