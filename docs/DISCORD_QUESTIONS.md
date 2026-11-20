# Discord message (ready to paste into the Builder Challenge help channel)

Hi QDay team! I'm building an agent-payments project on Aevum, using Kernel v3.1, EntryPoint v0.7, tUSD8 and x402. A few questions:

1. **Bundler:** we found `https://bundler.qday.info` (Rundler, chain 44005, EntryPoint v0.7). Is that the official endpoint, and what are its rate limits? (`bundler.qday.io` doesn't resolve any more.) We see two issues: a Kernel v3.1 UserOp with factory initCode is rejected with "op code validation error", and a UserOp from an already-deployed Kernel is accepted (userOpHash `0xedb6cfbc8c0a93d70cec21a552d209bb51dd2a7e7188230928b9aa184088595e`) but never bundled. Is the bundler's executor funded / is bundling enabled?
2. **tUSD8 for the demo:** the demo runs an agent economy with many micro-payments. Could we get a grant of roughly 200 tUSD8 to a test address?
3. **Paymaster / x402:** are the stablecoin paymaster and the x402 facilitator live on Aevum yet? If so, what are the addresses or URLs? (If not, we're happy to run an open-source facilitator that other builders can use.)
4. **Verification:** is there an ETA for the Blockscout verifier? Is Sourcify or publishing the source at a commit an acceptable substitute for judging?
5. **zkEVM limits:** are there any counter or OOC limits we should design under? (`zkevm_estimateCounters` currently returns "method handler crashed".)
6. **PQ precompiles:** is the planned ML-DSA-65 / hybrid verify ABI (`abi.encode(publicKey, message, signature)` → bool) stable enough to target for forward compatibility?

A few small things we noticed, in case they're useful: the starter kit's `tools/check-shanghai.mjs` reports false TSTORE/TLOAD hits on some third-party bytecode (data after the runtime code, and via-IR data sections); happy to open a PR. the Starter Guide lists `wss://rpc-test.qday.info`, but the starter kit says there's no WebSocket. Also, the Kernel v3.1 meta-factory (`0xd703…42d5`) isn't deployed, so the ZeroDev SDK's default deploy path fails unless you set `useMetaFactory: false`.

Thanks!
