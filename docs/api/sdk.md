# `@quartermaster/sdk` reference

Grant, redelegate, revoke and pay from Quartermaster budgets on Aevum (chain 44005). The SDK builds and signs
ERC-7710 delegations, reads what an agent can still spend straight from the enforcers, and pays x402 resources
through the `erc7710` method. It never asks for a private key: you pass a signer.

- Source: [`packages/sdk/src`](../../packages/sdk/src) (entry [`index.ts`](../../packages/sdk/src/index.ts); browser
  entry [`browser.ts`](../../packages/sdk/src/browser.ts) leaves out the Node-only `castSigner`).
- Built on [`@quartermaster/x402-aevum`](../../packages/x402-aevum/README.md) and viem 2.57.
- Status: workspace package (`"private": true`), not on npm yet. The publish plan is in
  [`docs/ecosystem/npm-publish-plan.md`](../ecosystem/npm-publish-plan.md). Until then, use it from this monorepo.

Units: amounts are **atomic tUSD8 as `bigint`** (6 decimals: `10_000n` = 0.01 tUSD8). Times are unix seconds as
`bigint`. A chain is always **leaf-most first, root last** (`[agent's own delegation, …, root]`), the
permission-context order the DelegationManager expects.

## Contents
- [Context](#context)
- [Signers](#signers)
- [Grants and revocation](#grants-and-revocation)
- [Budgets and caveats](#budgets-and-caveats)
- [Payee checks](#payee-checks)
- [Paying x402 resources](#paying-x402-resources)
- [Human approvals](#human-approvals)
- [Hiring an agent (escrow)](#hiring-an-agent-escrow)
- [ABIs and constants](#abis-and-constants)
- [Errors](#errors)

## Context

### `createContext(input): Promise<QmContext>`
Everything the other calls need: an RPC client, the chain id delegations are signed for, and the deployed addresses.

| Field | Type | Notes |
|---|---|---|
| `rpcUrl` | `string` | HTTPS JSON-RPC. Aevum has no WebSocket. |
| `deployments` | `Record<string, unknown>` | Parsed [`deployments/44005.json`](../../deployments/44005.json). Must include the Phase 2 keys (`ERC8004IdentityRegistry`, `VerifiedPayeeRegistry`). |
| `chainId?` | `number` | Defaults to the RPC's. A 440050 fork accepts the 44005 deployments. |
| `client?` | `PublicClient` | Bring your own viem client (retries 3, timeout 30 s by default). |

```ts
import { createContext } from "@quartermaster/sdk";
import deployments from "../deployments/44005.json" with { type: "json" };

const ctx = await createContext({ rpcUrl: "https://rpc-test.qday.info", deployments });
// ctx.dep.KernelDelegationManager, ctx.identityRegistry, ctx.breakerRegistry, ctx.engagementEscrow …
```
Throws in plain language if the deployments are for another chain or miss a Phase 2 key.

## Signers

### `interface DelegateSigner`
```ts
interface DelegateSigner {
  address: Address;
  sign?(args: { hash: Hex }): Promise<Hex>;          // raw-hash ECDSA; only Kernel owners (CFO) need it
  signTypedData(td: TypedDataDefinition): Promise<Hex>;
}
```
Anything that fits works:
- a viem `LocalAccount` (tests, throwaway browser keys: the judge sandbox uses `generatePrivateKey()` in the browser);
- the isolated signer service: `remoteSigner(url, token, agent)` from `@quartermaster/signer/client`
  ([`services/signer/src/client.ts`](../../services/signer/src/client.ts)). It runs a pre-sign policy that mirrors the
  on-chain caveats and refuses with a code such as `over-parent-cap` or `payee-dropped`;
- `castSigner(name, repoRoot)` (Node only): signs with a `qm-*` Foundry keystore through `cast wallet sign`. The key
  is decrypted inside `cast`; your process sees addresses and signatures only.

## Grants and revocation

Grants are signatures: free and instant. Every caveat at every level is enforced when a payment redeems the chain.

### `grantRoot(ctx, g: RootGrant): Promise<Delegation>`
The treasury's root grant to an agent, signed by the treasury owner as a Kernel v3.1 ERC-1271 signature.

| Field | Meaning |
|---|---|
| `treasury` | The Kernel v3.1 account holding tUSD8, with the DelegationManager installed as executor |
| `owner` | Its ECDSA root owner (must implement `sign`) |
| `delegate` | The agent's address |
| `cap` | Lifetime cap, atomic tUSD8 |
| `expiresAt` | Unix seconds |
| `payeePolicy?` | Default `{ minScore: 70, minCount: 1n, maxAge: 0 }`: payees must be ERC-8004-verified. `null` omits the rule (not recommended) |
| `period?` | `{ amount, periodSeconds, start? }`: at most `amount` per period. `start` defaults to a minute before the earlier of the wall clock and the chain head |
| `salt?` | Random by default |

Caveats written: `AllowedTargets [tUSD8]`, `AllowedMethods [transfer]`, `ValueLte 0`, `ERC20TransferAmount cap`,
`Timestamp ≤ expiresAt`, `CircuitBreaker(treasury)`, optional `ERC20PeriodTransfer`, and `VerifiedPayee (ERC-8004)`.

```ts
import { grantRoot } from "@quartermaster/sdk";
const monthEnd = 1_798_675_200n;
const growthGrant = await grantRoot(ctx, {
  treasury: "0xC19314F353a846E5E3332c69B596CC7731295A68",
  owner: cfo,                                  // DelegateSigner with sign()
  delegate: growth.address,
  cap: 500_000n,                               // 0.50 tUSD8
  expiresAt: monthEnd,
  period: { amount: 500_000n, periodSeconds: 604_800n },
  payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 },
});
```

### `buildRootGrant(ctx, g): Promise<UnsignedDelegation>`
The same grant, unsigned, for owners that can't sign raw hashes. A browser wallet signs the Kernel-wrapped digest as
EIP-712 typed data (`kernelV31TypedData(delegationDigest(...), treasury, chainId)` from `@quartermaster/x402-aevum`),
then the signature is `0x00 ‖ sig` (`kernelV31Signature`). The console's setup wizard does exactly this.

### `redelegate(ctx, r: Redelegation): Promise<Delegation>`
An agent hands a narrower slice of its own budget to another key. Only the parent's delegate can sign it.

| Field | Meaning |
|---|---|
| `parent` | The delegation the signer holds |
| `signer` | The parent's delegate |
| `delegate`, `cap`, `expiresAt` | The child's key, cap and expiry |
| `realm` | Treasury whose breaker governs the branch |
| `period?`, `extra?`, `salt?` | Optional rate limit; extra caveats (e.g. a narrower Merkle payee list) |

```ts
const researchGrant = await redelegate(ctx, {
  parent: growthGrant, signer: growth, delegate: research.address,
  cap: 50_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400),
  realm: "0xC19314F353a846E5E3332c69B596CC7731295A68",
});
```
A child that claims more than its parent signs fine but can never spend more: the parent's caveats run on every
payment ([red-team case 03](../evidence/redteam-44005.md#03-over-delegation-over-delegation-a-child-grant-larger-and-longer-than-its-parent)).
`getBudget` reports the real number.

### `revokeCall(ctx, d): { to, data }`
Calldata for `DelegationManager.disableDelegation(d)`. The delegator must send it: for a root grant that's a treasury
UserOp, for an agent's link a plain (legacy) tx from the agent. Revocation is permanent and kills every chain through
the link.

### `breakerCalls`
Guardian stop switches, one transaction each, ~51k gas. Calldata for the
[`BreakerRegistry`](../../contracts/src/breaker/BreakerRegistry.sol):

| Call | Effect |
|---|---|
| `breakerCalls.tripDelegation(ctx, realm, hash, reason)` | Freeze one link and everything under it |
| `breakerCalls.quarantineAgent(ctx, realm, agent, reason)` | Block an agent as delegator or redeemer anywhere in the realm |
| `breakerCalls.tripRealm(ctx, realm, reason)` | Freeze every budget of the treasury |

Only the realm (the treasury itself, via a UserOp) can reset a trip (`resetDelegation`, `releaseAgent`, `resetRealm`).

## Budgets and caveats

### `getBudget(ctx, chain, now?): Promise<Budget>`
What an agent can still spend, read from the enforcers, so it matches what the chain will allow.

```ts
const b = await getBudget(ctx, [researchGrant, growthGrant]);
// b.remaining   smallest remaining cap on any link (bigint | undefined)
// b.spendable   false if any link is revoked, expired, frozen, quarantined, or the budget is used up
// b.blockedBy   e.g. "link 2 (0x50e77d… → 0x3Ab772…) has been revoked"
// b.links[i]    { hash, delegator, delegate, cap, spent, remaining, expiresAt, period, realm, disabled, expired, breaker }
```
`breaker` is `BreakerRegistry.check`: 0 ok, 1 treasury frozen, 2 branch frozen, 3 delegating agent quarantined, 4 paying
agent quarantined (`BREAKER_CODES` has the plain-language text).

### `linkTerms(ctx, d): LinkTerms`
Decodes the caveats the SDK writes (cap, expiry, realm, period, payee mode) by enforcer address. Unknown caveats are
ignored here but still enforced on chain.

### `describeDelegation(ctx, d): string[]`
The caveats in plain English, for consoles, MCP output and approval prompts:
```
0xC193… lets 0x50e7… spend from this budget.
At most 0.5 tUSD8 in total.
At most 0.5 tUSD8 every 7 day(s).
Expires 2026-11-30T23:59:59Z.
Only ERC-8004-verified agents can be paid.
A guardian of treasury 0xC193… can freeze it instantly.
```

## Payee checks

Payment parameters come only from typed sources. These functions read nothing but the seller's x402
`PaymentRequirements` and the ERC-8004 / VerifiedPayee registries.

| Function | Returns |
|---|---|
| `checkPayee(ctx, requirement, policy?)` | `{ ok: true, agentId, wallet }` or `{ ok: false, reason }`. The seller's `extra.erc8004AgentId` is only a hint: it must match the registered wallet, and the agent must be in the verified set |
| `checkPayeeAgent(ctx, payee, agentId, policy?)` | Same check for an address and agent id |
| `payeeScore(ctx, agentId)` | `{ score, reviews, updatedAt }` from the registry's cache, or `null` |
| `DEFAULT_PAYEE_POLICY` | `{ minScore: 70, minCount: 1n, maxAge: 0 }` |

Example refusals, word for word: "Agent 4 isn't in the verified payee set (needs score ≥ 70 from ≥ 1 review)." and
"0xfd0f2BD5…4c29 isn't the wallet registered for agent 1 (0xfD0f2b2D…4c29)." (a lookalike address).

## Paying x402 resources

### `payX402(ctx, url, o: PayOptions): Promise<PayResult>`
Fetches `url`; on a 402 it picks the `exact` / `erc7710` requirement for this chain, checks the payee, the per-payment
limit and the budget, signs a single-use leaf to the facilitator's relayer and retries with `PAYMENT-SIGNATURE`.

| Option | Meaning |
|---|---|
| `chain` | The payer's authority, `[its own delegation, …, root]` |
| `signer` | The payer agent (delegate of `chain[0]`) |
| `realm?` | Treasury whose breaker governs the payment (default: root delegator) |
| `payeePolicy?`, `maxAmount?` | Stricter payee rule; refuse anything above this many atomic units before signing |
| `purpose?` | 32-byte task / invoice id bound into the leaf (`PurposeTagEnforcer`) |
| `pendingRetries?`, `pendingDelayMs?` | While settlement is pending, resend the **identical** payment (default 30 × 3 s). Never pays twice |
| `onStatus?` | `challenged` → `signed` → `pending` → `settled` / `failed` |
| `init?`, `fetch?` | Request options; custom fetch |

```ts
const r = await payX402(ctx, "https://backend-production-0fb17e65.up.railway.app/vendors/marketdata/report", {
  chain: [researchGrant, growthGrant],
  signer: research,
  maxAmount: 20_000n,
  onStatus: (s) => console.log(s.stage),
});
if (r.ok) console.log(r.tx, r.settlementId, r.leafHash, r.body);
else console.log(r.stage, r.reason);   // stage: "free" | "policy" | "seller" | "settlement"
```

`PayResult` on success carries `tx`, `settlementId`, `amount`, `payTo`, `agentId`, `leafHash`, `purpose`, the
`payment` sent, the `requirement` and the facilitator's `settlement`. On failure it says **where** it stopped:

| `stage` | Meaning | Example `reason` |
|---|---|---|
| `free` | The resource didn't ask for payment | |
| `policy` | Refused before signing (nothing signed, nothing spent) | "Can't spend: link 2 (…) expired." · "The price (30000) is more than the budget left (20000)." |
| `seller` | The vendor refused the payment | "This payment has already been used for an earlier request. Replays are rejected; make a new payment." |
| `settlement` | The facilitator refused or the tx failed | "The payee isn't on the verified payee list for this budget. (VerifiedPayeeEnforcer:payee-not-verified)" |

For an EOA or ERC-1271 payer without delegations, use `createEip3009Payment` + `fetchWithPayment` from
`@quartermaster/x402-aevum` directly ([its README](../../packages/x402-aevum/README.md#quick-start)).

## Human approvals

When an agent asks for more than it may spend alone, the CFO approves **one exact payment** by signing a single-use
root delegation. The CFO's signature then sits at the root of the paid chain.

### `grantSingleUse(ctx, g): Promise<Delegation>`
Caveats: tUSD8 `transfer` only, `ERC20TransferAmount = amount`, `LimitedCalls 1`, expiry `APPROVAL_TTL_SECONDS`
(600 s) by default, the treasury's breaker, and a one-payee Merkle allowlist.
```ts
const approval = await grantSingleUse(ctx, {
  treasury: TREASURY, owner: cfo, delegate: research.address,
  payee: "0xfD0f2b2D6F0396Ac8D2551bCA376C211f19d4c29", amount: 10_000n,
});
```

### `payX402Approved(ctx, url, o): Promise<PayResult>`
Pays with the approval. Refuses unless the seller's live requirement equals exactly what was approved
(`expect: { payTo, amount, asset? }`). Evidence: [0x24caea74…](https://explorer-test.qday.info/tx/0x24caea740e165b7262dc20060aff7f716c94a5e09442887490da29d580aba17b).

## Hiring an agent (escrow)

A hired agent's fee sits in [`EngagementEscrow`](../../contracts/src/escrow/EngagementEscrow.sol) until an ERC-8004
validator scores the delivery. Everything here returns calldata or typed data; sending transactions is the caller's
job (as legacy txs).

| Function | What it does |
|---|---|
| `newEngagementTerms(ctx, n)` | Builds `EngagementTerms`. The payee is read from the ERC-8004 registry (`providerWallet`) and must be verified; `requestHash` binds the job spec to a salt; `minResponse` defaults to 80 |
| `engagementId(ctx, t)` | Same as the contract's id. It is also the EIP-3009 nonce |
| `escrowFundingTypedData(ctx, t, validAfter, validBefore)` | tUSD8 `ReceiveWithAuthorization` typed data (to = escrow, nonce = engagement id) |
| `signEscrowFunding(ctx, t, { owner, kind: "kernel" \| "eoa", validForSeconds? })` | The buyer's single-use funding signature. For the Kernel treasury it's ERC-1271 by the CFO (10 min by default) |
| `escrowCalls.fund / release / refund / accept` | Calldata. Anyone may send `fund`, `release` (score ≥ threshold) and `refund` (failed score or past deadline); `accept` is buyer-only |
| `validationCalls.request / respond` | ERC-8004 `validationRequest` (provider's owner or operator) and `validationResponse` (validator). A failing score needs a non-zero `responseHash` or a tag to count before the deadline |
| `engagementState(ctx, t)` | One read for an idempotent resume: `status`, `authorizationUsed`, `answered`, `response`, `releasable`, `refundable`, plain `summary` |
| `getValidation`, `validationResult`, `escrowValidationRegistry`, `canFileValidation`, `deliverableUri`, `providerWallet`, `requireEscrow` | Helpers |

```ts
const terms = await newEngagementTerms(ctx, {
  buyer: TREASURY, providerAgentId: 3n, amount: 30_000n,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 7_200), validator: VALIDATOR, jobSpec: "Translate the brief to French",
});
const auth = await signEscrowFunding(ctx, terms, { owner: cfo, kind: "kernel" });
const tx = escrowCalls.fund(ctx, terms, auth);          // send as a legacy tx from any account
// later
const s = await engagementState(ctx, terms);
if (s.releasable) send(escrowCalls.release(ctx, s.id));
```
Evidence: fund [0x1a98155e…](https://explorer-test.qday.info/tx/0x1a98155ec8d6a80e3d5e9ffb1d2feca32d0ea7b6f847cd7fb6dd646d87cf141b),
validation [request](https://explorer-test.qday.info/tx/0xe0035e7d471802fe4f6d00bbca0e619156eaeb8ae51c75dc0d53f40967b42381) and
[response](https://explorer-test.qday.info/tx/0x6dc73276ec1dd0df37f1fd0e058f5d0211bae37ca97de6925f0edc41cfef8dd5),
release [0xeb877ab8…](https://explorer-test.qday.info/tx/0xeb877ab86c29dd7c25d27ce1ba26e0ec400f13f60274b58fb8b97a71c526efd7).

## ABIs and constants

| Export | Content |
|---|---|
| `breakerRegistryAbi`, `erc20TransferAmountAbi`, `identityRegistryAbi`, `verifiedPayeeRegistryAbi` | The reads and calls the SDK uses ([`abi.ts`](../../packages/sdk/src/abi.ts)) |
| `engagementEscrowAbi`, `validationRegistryAbi`, `identityOperatorAbi` | Escrow and ERC-8004 validation |
| `BREAKER_CODES` | `BreakerRegistry.check` codes in plain language |
| `EngagementStatus`, `ENGAGEMENT_STATUS_NAMES` | `none`, `funded`, `released`, `refunded` |
| `APPROVAL_TTL_SECONDS` | 600 |
| `PACKAGE` | `"@quartermaster/sdk"` |

Lower-level pieces (delegation hashing and signing, caveat builders, Kernel ERC-1271 helpers, x402 headers and
schemas) live in `@quartermaster/x402-aevum`; see its [public API table](../../packages/x402-aevum/README.md#public-api).

## Errors

The SDK throws plain-language `Error`s for programming mistakes (wrong signer, a missing deployment key, a zero
amount). Spending refusals are **returned**, not thrown, as `PayResult` with `ok: false`, so an agent can show the
reason to a human. Revert reasons from the chain are translated by `translateRevert` in
[`packages/x402-aevum/src/errors.ts`](../../packages/x402-aevum/src/errors.ts), keeping the raw reason in brackets.

## Not in the SDK yet
- The `createSessionKey()` compatibility shim for QDay's planned SDK API (PLAN §7.3 item 16) isn't built; the package
  description mentions it. See the [roadmap](../../README.md#13-roadmap).
- `deliverableUri` uses Node's `Buffer`; in a browser bundle, provide a polyfill or build the data URI yourself.
