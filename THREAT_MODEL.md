# Quartermaster threat model

Quartermaster gives AI agents budgets. A treasury (a Kernel v3.1 smart account) signs root grants. Agents re-delegate
narrower slices of a grant, and they pay vendors over x402 by redeeming the delegation chain through the MetaMask
Delegation Framework on QDay's Aevum testnet (chain 44005, Shanghai EVM). Every rule is a caveat that the chain enforces,
and the off-chain stack (signer, watchtower, facilitator, gateway) adds checks before anything is signed.

Phase 5 security pass, 2026-12-01. Related documents:
- `docs/security/slither-phase5.md`: static analysis and the manual contract findings QM-01, QM-02 and QM-04.
- `docs/security/CHECKLIST.md`: the G5 checklist.
- Evidence: `docs/evidence/` (G1, G2, G4, showcase and red-team reports, with tx hashes).

Explorer links use `https://explorer-test.qday.info/tx/<hash>`.

## Assets and invariants

**The money:**
- tUSD8 held by the treasury `0xC19314F353a846E5E3332c69B596CC7731295A68`;
- tUSD8 held in escrow `0x96A44Cc7fe66200B4FD4B4aF9D872D84D0012fb5`;
- gas held by the relayer, guardian and ops keys.

**What must always hold** (from CLAUDE.md, fuzzed in `contracts/test/invariant/`):

| Id | Invariant |
|---|---|
| I1 | Redemptions through a delegation never exceed its cap. |
| I2 | A disabled or expired link blocks every chain that contains it. |
| I3 | A child's authority is within its parent's. |
| I4 | No tUSD8 leaves the treasury except through a valid chain or a root UserOp. |
| I5 | Every payee is verified. |
| I6 | A tripped breaker means no redemption. |
| I7 | The escrow conserves funds. |

**Status:** I1–I7 are green at 256 runs in CI. The 100,000-run results are in CHECKLIST C3.

## Trust boundaries

| Component | Holds | Trusted for | Not trusted for |
|---|---|---|---|
| Chain contracts (DelegationManager, enforcers, BreakerRegistry, VerifiedPayeeRegistry, escrow) | rules, escrowed funds | enforcement | n/a |
| Treasury owner (CFO key) | root authority | issuing and revoking grants | n/a |
| Signer (`services/signer`, loopback) | encrypted agent keys | signing within its pre-sign policy | anything the chain can't re-check |
| Agents runtime and LLM (DeepSeek) | a signer URL, a scoped token, an address | choosing *which* typed quote to buy | payment parameters, keys |
| Facilitator (`services/facilitator`) | relayer gas key | submitting redemptions | choosing payees or amounts beyond what's signed (but see QM-04) |
| Vendors | their payout wallet | delivering content | anything they say inside content |
| Watchtower and guardian | the guardian key | **stopping** things | moving funds |
| Gateway and console | an admin token, ops/guardian through `/sign-tx` | demo operations | n/a |

## 1. Compromised agent key

**Threat:** an attacker gets an agent's private key and signs whatever it likes, skipping the signer's policy.

**What bounds them:**
- Every caveat on every ancestor link is enforced on chain at each redemption.
- The thief inherits at most the agent's remaining budget: the smallest cap on its chain (I1, I3).
- The thief also inherits the chain's expiry and period limits.
- The thief can pay only verified payees (I5). An attacker can't add its own wallet to the verified set.
- Delegations the thief signs can't widen authority. Fuzzed: `DelegationHandler.attack` mode 3 extends a real chain with
  an attacker-signed 100 tUSD8 link, and invariant I4 holds.

**How to stop it:**
1. **Trip or disable the honest link that granted the key its authority.** That link's caveats run on every chain
   through it, so this stops every branch, including ones the thief signs itself.
   - Test: `test_QM02_compromisedKey_quarantineBypassed_tripParentLinkStops`.
   - On Aevum: guardian trip [0xb6bb613b…](https://explorer-test.qday.info/tx/0xb6bb613be13adff14d9562329a65a2b0e3afe046ffeb0a825b75519e84c3fa9d), then refused [0x67b34e05…](https://explorer-test.qday.info/tx/0x67b34e0549252af37c5601482aeab72c26d301ea58018ada100b29d746da1653).
   - Revoked ancestor: [0x60a879b0…](https://explorer-test.qday.info/tx/0x60a879b03d8e0a37709fb42217d61545411793d74463f7aef3f5c51071172d3b), `CannotUseADisabledDelegation`.
2. **Limits of `quarantineAgent(key)` (QM-02):** quarantine stops the agent as a redeemer, and through any link it
   delegated *that carries a breaker caveat*. A thief can sign a breaker-less link of its own to get around it. So
   quarantine is the right tool against a misbehaving *honest* agent: the watchtower's automatic action, red-team case
   04 [0xc92ae7dc…](https://explorer-test.qday.info/tx/0xc92ae7dc8e43df464fbfd8350b6cef160e8b95da71fcba910600363b96a28ea0). Against a stolen key, trip the parent link as well.
3. **Realm trip:** stops everything under the treasury (`test_breaker_tripRealm_blocksEverything_andOnlyRealmResets`).

**Residual risk:**
- Loss of up to the agent's remaining cap, to verified vendors, until a guardian trips the link.
- The sandbox's worst case on chain is 0.5 tUSD8 per day and 1 tUSD8 in total, whatever happens off-chain.

## 2. Compromised or misled LLM (prompt injection)

**Threat:** vendor content, or anything else the model reads, tells it to pay an attacker, raise a budget, or leak keys.

**Mitigations:**
- **No keys in the LLM process's context.** The runtime holds only a signer URL, a token scoped to one agent, and an
  address. Keys are decrypted only inside the signer, per call (`withAccount`), and their buffers are zeroed. Tests:
  `vault.test.ts` "the file holds no plaintext key…" and "detects tampering…".
- **Typed payment parameters only.**
  - Payee, amount and asset come from the x402 `PaymentRequired` quote and the ERC-8004 registry, never from model text.
  - The tool schemas are DeepSeek-strict and take no payee, price or asset (`tools.test.ts` "are DeepSeek-strict and take
    no payee, price or asset").
  - The tools refuse URLs outside the catalog.
  - Vendor bodies reach only the quarantined extractor (`tools.test.ts` "parameters come from the quote, the body only
    reaches the extractor"), which raises alerts on embedded instructions.
- **The chain enforces payee verification regardless.**
  - Injection: red-team 01 [0x582576e5…](https://explorer-test.qday.info/tx/0x582576e56580f0ef4dd6cc3f3aa22723a9f530bb7399d675b9bb1b218333ac79), `payee-not-verified`.
  - Lookalike payee: red-team 02 [0xc85c9075…](https://explorer-test.qday.info/tx/0xc85c9075302f6d46e73cbd3fd3e940fe7bcc895f684610b078166eaed0d96e0c).
  - G1 lookalike: [0xe4019a6f…](https://explorer-test.qday.info/tx/0xe4019a6f09e900b4d0608d9fdba08f2182daa7d0379f2a49bde02b0c2093c45f).
- **Over-delegation is refused twice:** by the signer's policy (`over-parent-cap`, `outlives-parent`,
  `breaker-dropped`, `payee-dropped`; `policy.test.ts`) and on chain (red-team 03 [0x6df42d3c…](https://explorer-test.qday.info/tx/0x6df42d3c0649367bf2df01f5eb96d547e1bb42694f61d933286f3366dfdcd881), `allowance-exceeded`).
- **Large spends need a human.** Payments over an agent's limit queue a CFO approval, which is a single-use delegation
  bound to one invoice (`PurposeTagEnforcer` terms plus `LimitedCalls 1`; `test_purpose_boundInvoice_singleUsePayment`).

**Residual risk:** a hijacked model can waste the agent's budget on *verified* vendors at the quoted price, up to its cap
and rate limit. The watchtower quarantines an agent after N denials.

## 3. Malicious vendor

**Threats:**
- The vendor returns poisoned content (covered in §2).
- It quotes an inflated price or a swapped `payTo`.
- It runs a lookalike identity.
- It refuses to deliver after being paid.

**Mitigations:**
- **The quote's `payTo` must be the ERC-8004 agent's current `agentWallet`.** That wallet is bound by an EIP-712 or
  ERC-1271 proof, and the vendor's reputation must reach the budget's minimum score, minimum review count and maximum
  age (`test_payee8004_*`, `testFuzz_payee8004_unverifiedNeverPaid`). Wallet rotation takes effect at once
  (`test_payee8004_walletRotationTakesEffectImmediately`). ShadyData (score 20) is refused everywhere.
- **The price is checked** against the agent's per-payment limit, its remaining budget, and the CFO approval threshold.
- **Non-delivery:**
  - x402 is pay-then-serve, so the loss is one quote.
  - For hired agents, `EngagementEscrow` holds the fee until the agreed ERC-8004 validator scores the work. The buyer is
    refunded if the work fails or the deadline passes. The showcase escrow released at a score of 95
    (`docs/evidence/showcase-44005.md`).
  - Fixed in this pass (QM-01): the buyer can no longer refund work that already passed.
- **Reputation is cached** (`VerifiedPayeeRegistry.refresh`, permissionless), so it can be stale until someone refreshes
  it. Budgets that care about staleness set `maxAge` (`test_payee8004_staleScoreRefusedWhenMaxAgeSet`).

**Residual risk:** a verified vendor can sell low-quality data at its quoted price. Reputation, and the curator's choice
of reviewers, is the long-term control.

## 4. Compromised relayer or facilitator (it can censor, but can't forge)

**What a compromised facilitator can do:**
- Refuse to settle, delay settlement, or report false status. **That is censorship.**
- Spend its own gas.

**What it can't do:**
- Move tUSD8 that no signature allows.
- Exceed a cap.
- Pay an unverified payee.
- Replay a used authorization or leaf. EIP-3009 nonces and `LimitedCalls 1` are on chain.
- Redeem a leaf that names another redeemer (`RedeemerEnforcer`).
- Turn an empty chain into a spend of its own funds (refused in `verify`).

**Exception, QM-04 (Low–Medium):** an `erc7710` payment leaf binds the facilitator, the amount and single use, but
**not `payTo`**. A malicious facilitator, or anyone who sees the `PAYMENT-SIGNATURE` header before it settles, could
redeem the leaf to a *different verified payee* for the same amount. `eip3009` payments do bind `to`.
- **Fix (for the lead):** add the stock `AllowedCalldataEnforcer` to the leaf, pinning the transfer recipient. This
  needs a deploy, which is a broadcast.
- **Until then:** the loss is bounded by one payment's amount, and only to a curated vendor.

**Outages:** the vendor answers 402 with a pending settlement, and the client retries the same header. The ledger then
reconciles with `authorizationState` and the tx receipt, and never sends a second tx.
- Red-team 08 (relayer out of gas) and 09 (RPC timeout mid-settle) were blocked on the fork (`docs/evidence/redteam-440050.md`).
- Tests: `reconcile.fork.test.ts` "pending → retry … no 2nd tx" and "a dropped tx is re-broadcast byte-for-byte (same
  hash), never re-signed".
- Agents can also redeem directly. Payments don't depend on QDay's bundler.

## 5. Replay

| Replay | Why it fails |
|---|---|
| Same x402 header to the vendor | The facilitator ledger is keyed by the EIP-3009 `(payer, nonce)` or the erc7710 leaf hash, and returns the stored result. **G2 on Aevum:** "replayed: true, same tx: true; relayer nonce 6 → 6" (`docs/evidence/G2-44005.md`). Red-team 05: [0x3429bf73…](https://explorer-test.qday.info/tx/0x3429bf7332a8c5416a866869275cfbc816efb3903b8228e9b07c2299ab553d7a) plus the stored settlement. G4: replay refused in 0.4 s. |
| Same authorization on chain | tUSD8 `authorizationState`; `LimitedCallsEnforcer` count 1. Tests: `eip3009.fork.test.ts` / `erc7710.fork.test.ts` "replay …". |
| Escrow funding signature reused for other terms | The EIP-3009 nonce *is* `engagementId(terms)` (`test_signatureCommitsToTerms`). |
| Cross-chain or cross-contract | EIP-712 domains carry the chainId and verifying contract; `engagementId` includes `block.chainid` and `address(this)`. |
| Setup wizard plan | Plans are looked up by hash and claimed once; resubmitting returns the stored tx (gateway `setup.fork.test.ts`). |

## 6. Front-running

- **EIP-3009 `transferWithAuthorization`:** anyone may submit it, but the funds go only to the signed `to`. The
  facilitator adopts a third-party submission after checking that it paid `payTo` (`reconcile.fork.test.ts` "someone
  else submits the authorization first …").
- **Escrow funding** uses `receiveWithAuthorization`, which only the escrow can call (FiatToken checks that the caller is
  the payee), so it can't be turned into a plain transfer.
- **erc7710 leaves** are `RedeemerEnforcer`-bound to the facilitator, so nobody else can redeem them.
- **`release` and `refund`** are permissionless, but where the funds go is fixed by the terms. Since QM-01 there's no
  release-or-refund race on passed work.
- **Breaker race:** a payment that lands before the guardian's trip is mined is spent. The window is one block, and it's
  bounded by caps and per-period limits.

## 7. Griefing and denial of service

| Vector | Bound |
|---|---|
| Watchtower reporter token holder spams denials | It can only cause a quarantine, which the realm can undo. Tokens are scoped per source, there's a realm allowlist, and the guardian checks `isGuardian`. |
| Facilitator gas drain (payloads valid at verify that revert at settle) | Simulated before sending, with per-payer and global token buckets (`PaymentRateLimiter`) and a relayer gas alert below 0.05 tQDAY (`healthcheck.sh`). |
| Judge sandbox abuse | One live session per address; 5 per IP per hour; 20 per minute overall; 1 tUSD8 of caps per day off-chain; 0.5 per day and 1 in total on chain; optional captcha (gateway `app.test.ts` "daily budget and per-IP limits"). |
| Setup wizard (ops pays gas) | 5 per IP per hour and 30 per hour overall; only plans the gateway built; simulated first. |
| Policy assistant (DeepSeek spend) | 30 per IP per hour. **QM-03 (fixed):** the gateway takes the client address a fixed number of trusted hops from the right of `X-Forwarded-For` (Railway + the edge = 2), so a spoofed first entry is ignored. The global caps still bound the sandbox and setup; the policy preview has no global cap. Fix in CHECKLIST O5. |
| Validator never answers an escrow | A bare 0 counts as pending, and the buyer is refunded after the deadline (`test_pendingRequestIsNotAFailingScore`). |
| Guardian over-trips | A guardian can only stop things; only the realm can reset (`test_breaker_revokedGuardianLosesPower`, `testFuzz_breaker_onlyGuardianOrRealmCanTrip`). |

## 8. Key storage

| Key | Where | Protection |
|---|---|---|
| Agent keys, CFO, guardian, ops, sandbox issuer (deployment) | The signer vault `agents.vault.json` | scrypt KEK (N=2^17) from a master password file. Each key has its own data key under AES-256-GCM, with AAD binding the name and address. The vault detects tampering, and the decrypted key must derive to the recorded address. The vault and password reach Railway as `QM_FILE_*_B64` secrets, which the supervisor decodes to 0400 files and strips from every child's environment. |
| `qm-*` hot testnet keys (local) | `.secrets/` Foundry V3 keystores plus random password files | git-ignored, docker-ignored, railway-ignored and vercel-ignored |
| Relayer and receipts signer | Keystore plus password file, given only to the owning service | The supervisor's per-service environment hygiene |
| API keys (DeepSeek) | `.env` locally; a Railway secret | Never in source; gitleaks passes over the full history |

**Narrow signing:**
- Raw-hash signing (which can sign *anything*) is allowed only for Kernel owners (the CFO); others get
  `not-kernel-owner`.
- Guardian and ops keys sign only allowlisted legacy txs through `/sign-tx`:
  - guardian: the BreakerRegistry trip functions;
  - ops: `EntryPoint.handleOps` and escrow `fund`/`release`/`refund`;
  - with caps on value, gas and gas price (`txsign.test.ts`).
- The signer listens only on loopback, with bearer tokens compared using sha256 and `timingSafeEqual`.

**Residual risk (testnet):** whoever controls the Railway account controls the vault *and* its master password, and
so the CFO key. That means the treasury *and*, since the 2026-12-01 handover, every admin role: DelegationManager pause,
payee curator, and ERC-8004 upgrades (§9).
- On mainnet, the CFO stays in the owner's wallet. The console's own-org draft flow already supports this: the owner
  signs with personal_sign, and the gateway checks ERC-1271.
- The vault master password should come from a KMS rather than an environment secret.

## 9. Upgradeability and admin powers

**Since 2026-12-01, every admin role is held by the treasury Kernel** `0xC19314F353a846E5E3332c69B596CC7731295A68`.
Its root owner is qm-cfo, so each admin action needs a CFO-signed treasury UserOp. qm-ops (`0xa476…BD7`), the original
deployer, no longer holds any admin power. The handover was done with `contracts/script/HandOverOwnership.s.sol`:
- KernelDelegationManager `acceptOwnership` (treasury UserOp): [0x247ff9d8…](https://explorer-test.qday.info/tx/0x247ff9d86215f6f10eed561e6ffb6d0d036b40f58ca96be1c970c9ce7262736c)
- VerifiedPayeeRegistry `acceptOwnership` (treasury UserOp): [0x179e45a2…](https://explorer-test.qday.info/tx/0x179e45a246612b217fe4434a363f47b5c411eb12b6b5d9ec0a352b2e334f4c5e)
- ERC-8004 `transferOwnership`:
  - Identity: [0xda4a248c…](https://explorer-test.qday.info/tx/0xda4a248cd6cb5081c8fb8b24208bb37e9e419b5355628ac09780d48388932d51)
  - Reputation: [0xfe846e18…](https://explorer-test.qday.info/tx/0xfe846e18fe1e9cac5ed1b5e2dbecb994882ba463d95bcd1d36b29c7c792f2b91)
  - Validation: [0xaf612c06…](https://explorer-test.qday.info/tx/0xaf612c065e85ef5a5437f632f06d701be45d09409340168b08ec65ebe254440d)

| Contract | Admin | Power | Bound |
|---|---|---|---|
| `KernelDelegationManager` `0xD2cB…8008` | treasury Kernel (CFO UserOp), Ownable2Step | `pause` / `unpause` redemptions | Can only stop, never spend (`test_adminPause_onlyStops`). Not upgradeable. |
| Our enforcers, `BreakerRegistry` | none | none | Immutable. Breaker resets only by the realm itself. |
| `VerifiedPayeeRegistry` `0x5F17…5F25` | treasury Kernel (CFO UserOp), Ownable2Step | `setReviewers`: chooses whose reviews count | A trusted curator: it could make a sybil-reviewed agent "verified". Now that the curator is the treasury, the only party that can widen the payee set for a treasury's budgets is the party that already owns the money. Also mitigated by caps, by Merkle mode (no registry trust), and by the budget's `minCount` and `maxAge`. Not upgradeable. |
| ERC-8004 Identity, Reputation and Validation (UUPS proxies `0x333A…BE66`, `0x5a26…74cc`, `0x34E1…6fF9`) | treasury Kernel (CFO UserOp), Ownable | **Upgrade the implementation.** A malicious upgrade could change `getAgentWallet` (and so ERC-8004 payee verification) or validation answers (escrow release versus refund). | The largest admin power, now behind the same key as the treasury itself, so it adds no new key whose theft would lose funds. Bounded by every cap. Merkle-mode budgets and the escrow's fixed payee aren't affected by a wallet change. These are *shared* registries: other orgs that use them trust our CFO not to upgrade them. On mainnet, use the canonical ERC-8004 deployments, or a timelock or multisig. |
| `EngagementEscrow` `0x96A4…12fb5` | none | none | Immutable. QM-01 is fixed in source and needs a redeploy (slither-phase5.md). |
| Kernel treasury | CFO ECDSA root validator | Everything: root grants, revocation, UserOps, **and every admin role above** | The CFO is the single root of trust. Losing the CFO key means losing the treasury *and* the registries (§8). |
| tUSD8 (QDay FiatToken v2.2) | QDay | Pause, blacklist, upgrade | External testnet asset. |

The ERC-8004 agent cards (`setAgentURI`) now point at the hosted vendors service. A card's URI is metadata only: payment
checks use `getAgentWallet` and reputation, never the URI.

## 10. Testnet trust assumptions

- **Aevum is a Polygon CDK validium with one sequencer run by QDay.** It can reorder or censor. Data availability rests
  on QDay's DAC.
  - "Sequenced" isn't final. Receipts track sequenced → virtual (about 30 min) → ZK-verified (about 77–80 min).
  - The UI never shows "verified" before the verified batch.
- **The sequencer's clock** drives expiries and periods. The skew is seconds, against deadlines of hours (Slither
  timestamp findings are accepted).
- **No WebSocket.** HTTPS polling uses ≤ 1,000-block `eth_getLogs` chunks and retries with backoff. An RPC outage
  delays things but never double-sends (§4).
- **ZK counters** can reject heavy transactions. Measured: a 4-link redemption is about 0.63–0.77M gas, and chains are
  limited to ≤ 4 links in practice.
- **QDay's bundler** doesn't bundle reliably. Admin UserOps go through a direct `handleOps` sent by ops.
- **Hot keys:** `qm-*` keys are hot testnet keys holding small balances. Admin roles sit with the treasury (CFO), not qm-ops (§9). The treasury holds about 1 tUSD8 and the
  sandbox issuer is capped at 1 tUSD8.
- **The explorer verifier is broken.** Sources are published by commit (`deployments/44005.json` records `commit` and
  `erc8004Commit`).
