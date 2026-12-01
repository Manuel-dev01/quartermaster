# Aevum testnet reference (verified 2026-11-16; re-verified 2026-11-16 20:00 UTC, changes marked **[updated]**)

Re-verify any time with `bash scripts/probe-aevum.sh`.

## Network
| Field | Value |
|---|---|
| Name | QDay Aevum Testnet |
| Chain ID | `44005` (`0xABE5`). CAIP-2 id: `eip155:44005` |
| RPC | `https://rpc-test.qday.info` (HTTPS only, **no WebSocket**) |
| Explorer | `https://explorer-test.qday.info` (Blockscout; API at `/api/v2`; verifier currently broken) |
| Faucet | Discord `/faucet <addr>`: 1 tQDAY + 5 tUSD8, once per account. Web: `https://faucet.qday.info` (5 tQDAY per 24 h) |
| Gas token | tQDAY (18 decimals). Gas price about 1 gwei; base fee 7 wei |
| Client | `cdk-erigon/2.0-qday-v2.61.19-validium`, zkEVM fork ID 12 (Polygon CDK validium) |
| Blocks | about 1.0 s; gas limit 30,000,000 |
| Finality | trusted (sequencer) → virtual → **verified** (ZK-proven). Use `zkevm_batchNumber`, `zkevm_virtualBatchNumber`, `zkevm_verifiedBatchNumber`, `zkevm_batchNumberByBlockNumber`. Verified lagged about 400 batches at the first probe and **527** (519,216 vs 518,689) at 20:00 UTC. |
| Bundler **[updated]** | **`https://bundler.qday.info`**: Rundler, `eth_chainId` → `0xabe5` (44005), `eth_supportedEntryPoints` → `[EntryPoint v0.7]`, `rundler_maxPriorityFeePerGas` → 999,999,993 wei. No `pimlico_*`/`zd_*` gas-price methods. Behind Cloudflare (`GET /` 403, JSON-RPC POST works, CORS `*`). It simulated a counterfactual Kernel v3.1 deploy + call correctly (S1). `https://bundler.qday.io` is **NXDOMAIN** (local DNS and 8.8.8.8). |

## EVM quirks
- **Shanghai.** PUSH0 works. `TSTORE`, `TLOAD`, `MCOPY` and `BLOBBASEFEE` fail with "invalid opcode".
- No P-256 precompile (RIP-7212 at 0x100). SHA256, RIPEMD-160 and MODEXP work.
- No Prague, so no EIP-7702.
- `eth_getLogs` covers at most 1,000 blocks per call.
- `debug_traceCall` works, which a bundler running in safe mode needs.
- `zkevm_estimateCounters` crashes ("method handler crashed").
- QDay's own tooling sends legacy (type-0) transactions. For UserOps, pay one flat price (`maxFeePerGas == maxPriorityFeePerGas` ≥ `eth_gasPrice`); Alto in legacy mode rejects anything else.
- Blocks really are ~1 s (1,000 blocks spanned 1,013 s) and mostly empty. Total txs 162,083; 23 on 16 Nov at 20:00 UTC.
- **[new]** `eth_call` accepts a **state-override** object (code injection worked; results match a local fork byte-for-byte). `eth_estimateGas` rejects it ("too many arguments, want at most 2"). Useful for facilitator `/verify` simulation.
- **[new]** `eth_estimateGas` under-sizes `EntryPoint.handleOps` (the tx then reverts `AA95 out of gas`). Set the tx gas ≥ the op's verification + call + preVerification gas plus overhead.
- **[new]** The kit's `tools/check-shanghai.mjs` gave false positives on third-party bytecode (data after the embedded runtime; via-IR data sections). Our copy fixes it and also gates on the compiled `evmVersion`.
- Public RPC round trip from our dev machine is ~1.0 s; batch reads where possible.

## Contracts on Aevum
| Contract | Address | Status |
|---|---|---|
| tUSD8 (FiatToken v2.2 proxy) | `0x456569838f1d43009A91ebA4263147Afd7233483` | ✓ 6 decimals; EIP-712 name `tUSD8`, version `2`; EIP-3009 and EIP-2612, including bytes-sig (ERC-1271) overloads; pausable and blacklistable |
| tUSD8 implementation | `0xD6bE708F41b07b2F4A7B48889b8e16626e317597` | ✓ |
| EntryPoint v0.7 | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` | ✓ |
| Kernel v3.1 implementation | `0xBAC849bB641841b44E965fB01A4Bf5F074f84b4D` | ✓ |
| Kernel v3.1 factory | `0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419` | ✓ |
| ZeroDev ECDSA validator | `0x845ADb2C711129d4f3966735eD98a9F09fC4cE57` | ✓ |
| ZeroDev ECDSA signer (permissions) | `0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF` | ✓ |
| Kernel meta-factory | `0xd703aaE79538628d27099B8c4f621bE4CCd142d5` | ✗ (so use `useMetaFactory: false`) |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | ✓ |
| Arachnid CREATE2 deployer | `0x4e59b44847b379578588920cA78FbF26c0B4956C` | ✓ |
| QDayFaucet (per qday.io) | `0xE5074CBbd046AFb491EB8692abD6cF7ECCC6dEE5` | not probed |
| ZeroDev policies (Call/RateLimit/Timestamp/Sudo/Gas) | — | ✗ |
| Safe 1.3 / 1.4.1, Permit2, CreateX, SimpleAccountFactory v0.7 | — | ✗ |
| MetaMask DelegationManager (canonical) | `0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3` | ✗ (we deploy our own Shanghai build, as `KernelDelegationManager`: the stock contract can't be installed as a Kernel executor; see ADR-001) |
| ERC-8004 registries (canonical vanity) | `0x8004A818…` / `0x8004B663…` | ✗ (we deploy our own) |

## Standards cheat sheet
- **x402 v2:**
  - Headers: `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`.
  - Facilitator endpoints: `/verify`, `/settle`, `/supported`.
  - The `exact` scheme supports the methods `eip3009` (default), `permit2` and `erc7710` (`redeemDelegations`).
  - `upto` is Permit2-only, so not on Aevum without deploying Permit2.
  - `batch-settlement` uses EIP-3009 deposits.
  - Spec: https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md
- **ERC-8004 v1:**
  - The Identity registry is ERC-721. `setAgentWallet(agentId, newWallet, deadline, sig)` takes an EIP-712 or ERC-1271 proof, and the wallet is cleared on transfer.
  - Reputation feedback is `giveFeedback(agentId, int128 value, uint8 valueDecimals, tag1, tag2, endpoint, feedbackURI, feedbackHash)`; `proofOfPayment` lives in the off-chain file.
  - Source: https://github.com/erc-8004/erc-8004-contracts
- **QDay planned API** (match it with a shim): `createSessionKey({ smartAccount, permissions: { target, selector, valueLimit, validUntil } })`. The Payment Agent fields are `maxSinglePayment`, `maxDailySpend`, `allowedRecipients`. Webhooks are HMAC-SHA256 with the header `x-qday-signature`.
- **QDay post-quantum, Phase 2 (2027):** ML-DSA-65 verify and hybrid ECDSA+ML-DSA-65 precompiles, called as `abi.encode(publicKey, message, signature)` → bool. Public key 1,952 bytes; signature 3,309 bytes. The address is not yet published.

- **JSON-RPC batch limit: 100 calls** (cdk-erigon `--rpc.batch.limit`). A batch of 101+ returns a single error object (`batch limit 100 exceeded`) instead of an array. Split larger batches (found 2026-12-01 when the receipts service's finality poll grew past 100 pending blocks during the soak).
