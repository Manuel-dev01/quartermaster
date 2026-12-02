# Phase 6 evidence run: hand-off (Aevum 44005)

Running log for producing the evidence listed in `docs/EVIDENCE.md` §9. Updated after each item so the work survives an interruption.

## State at resume (2026-12-02 12:17 UTC)
- Nothing broadcast yet in this run. Before the connection dropped only read-only calls were made (balances, block number).
- Balances seen: qm-ops 0.082053875 tQDAY / 3.75 tUSD8; treasury `0xC19314F3…` 0.008632606 tQDAY / 0.9191 tUSD8; cfo 0.002153512 tQDAY.
- `contracts/lib/delegation-framework` shows as modified only because of an untracked `foundry.lock` inside it, dated 2026-11-16 (not created by this run). The submodule HEAD is the pinned commit `b4b8c41`. Left untouched.
- The public RPC `https://rpc-test.qday.info` was failing DNS/TLS intermittently at resume.

## Items
| # | Item | Status | Tx |
|---|---|---|---|
| 1a | eip3009 x402 payment, EOA payer | done | 0xb6fc40280fca476e975d6b7873a3704b21386c3e59a9d6d4158fa0a0ebc210dc (block 4685383) |
| 1b | eip3009 x402 payment, Kernel treasury (ERC-1271) payer | done | 0x463ba0e3424a92bcad312047a4614d2fa4fda7bfa3611f3d5d0a1a4ff91c1699 (block 4685560). A first attempt got a bare 402 from the vendor; reconciled: no settlement record, authorizationState(nonce 0xfaf32c35…)=false and its 60 s validBefore expired, so it can never settle; retried with a fresh nonce |
| 2a | Escrow refund after deadline | done | fund 0x388d009dc014d56cfd01d8c482aa3065acc9a2d604468da8c5dd45b8b15fe7c7 (block 4686149), refund 0x34c4331260832124f44b2800f92546de74a5f12b094d61bad715c02c25cf4f77 (block 4686242); engagement 0x5487dd07… |
| 2b | Escrow release via buyer `accept(id)` | done | fund 0x3deb2f95d164a7f1292a3695ce9e2a343be9823825829fe087b3a5b8539afc1d (block 4686097), accept UserOp via handleOps 0x156153da8840c3b8e973d816b7b9ea123295d5f8962472b918079b0d8c366202 (block 4686106); engagement 0x65050025… Escrow totals after: funded 62000 = released 61000 + refunded 1000 + held 0 |
| 3 | ERC-8004 `giveFeedback` with proof-of-payment URI | done | 0x59ed4256791585312ebb700f562a01ed4570c070ac943f5522e1fec7018fd6b4 (block 4689566): treasury UserOp, agent 1, feedbackURI = data: feedback file with proofOfPayment (tx 0x463ba0e3…) + EIP-712 receipt 0x34d7d0ad…, feedbackHash 0x392172f7… |
| 4 | `tripRealm` on a throwaway realm | done | setGuardian(qm-guardian) UserOp 0x9ea67210a4e37130752a53914b65cf7a6cb0bb9cd3d1757f4b5bae9dd476e67a, tripRealm 0x4fb96e1231e673784af0b8d21c3843c5700b8ea52e144f5f393afa13b96214be (block 4689725), resetRealm UserOp 0x5d487e081d99fcbfbd3a0e8e66dab3e8efeb79489ed7b6fdf8c8db645c2c651b. Realm = throwaway Kernel 0x16D76307…; live treasury realm untouched (isRealmTripped=false) |
| 5 | Console revoke / kill reset | skipped | both routes are behind the gateway admin token (services/gateway/src/app.ts `admin` middleware); not read, not used |
| 6 | Setup wizard (optional) | done | 0x1c71431b261fcf786896ff97c46ef045c00ba574d495393717349d2146c57ef5 (block 4689649), relayed by the live gateway ops key 0xdaDB5BC3… |

## Notes
- Throwaway key created for items 4/6: qm-throwaway-p6 0x4Ac83Bfa6D1f3d1D74c8777Fc80C1308c171340D (keystore + password file in .secrets/, address appended to .secrets/addresses.txt). Its wizard Kernel would be 0x16D7630703e837fc1195EddAf36786FD8BAE87dB.
- Scripts: services/gateway/scripts/phase6/ (lib.ts, eip3009.ts, escrow.ts, feedback.ts, setup.ts, realm.ts; both escrow paths rehearsed on the fork first). Results file: docs/evidence/phase6-44005.json (scripts skip items already recorded).

## Next
All six items handled (5 skipped: admin token). Docs written: docs/evidence/phase6-44005.md + .json, docs/EVIDENCE.md §3 rows 21–28 and §9 pruned, DEVLOG entry. Remaining for the owner: console kill reset / revoke with the admin token (EVIDENCE.md §9).
