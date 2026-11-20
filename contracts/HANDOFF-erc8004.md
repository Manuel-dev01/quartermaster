# Handoff: ERC-8004 on Aevum + verified payees + escrow wiring (contracts side of G2)

**Status 2026-11-20: done, fork-verified, ready for the lead's Aevum run.** Nothing committed. Nothing broadcast to 44005.

## How the build works
- The ERC-8004 registries (lib/erc-8004-contracts, commit b9e466c) build in their own Foundry profile, `[profile.erc8004]`: solc 0.8.24, viaIR, shanghai, 200 runs, OZ 5.4.0 from `contracts/node_modules`. Run `npm ci` in contracts/; the package is private and outside the pnpm workspace. Output goes to `out/erc8004`.
- Scripts and tests load the registries by artifact path (`vm.getCode`). Nothing in our 0.8.23 code imports them.
- **Why a separate profile:** a first attempt used context remappings in the default profile. solc embeds every remapping in each contract's metadata, so that changed the metadata hash of every Phase 1 contract and moved every CREATE2 address. `g1.sh aevum` would then have redeployed Phase 1 at new addresses.
- With the separate profile, the default build is byte-identical to the live 44005 deployment. A read-only `DeployQuartermaster` simulation against Aevum reports `kept` for all 13 contracts.
- Build order: `FOUNDRY_PROFILE=erc8004 forge build`, then `forge build` / `forge test`. Both CI and `scripts/phase2-registries.sh` do this.

## Files
**Added**
- `contracts/package.json`, `contracts/package-lock.json`: OZ 5.4.0.
- `contracts/erc8004/ERC8004Artifacts.sol`: the profile's build target, imports only.
- `contracts/src/interfaces/IERC8004Registries.sol`: full registry interfaces plus `ERC8004WalletProof.digest`.
- `contracts/script/lib/ERC8004Deployer.sol`: the S4 deploy path. Plain CREATE: proxy → `HardhatMinimalUUPS.initialize` → `upgradeToAndCall(impl, initialize…)`. The broadcaster owns the proxies.
- `contracts/script/DeployERC8004.s.sol`:
  - deploys the registries (keeps them if already recorded and they have code);
  - deploys `VerifiedPayeeRegistry` and `EngagementEscrow` via Arachnid CREATE2, same salt scheme as DeployQuartermaster;
  - **merges** into `deployments/<chain>.json`, keeping every existing key.
- `contracts/script/RegisterAgents.s.sol`:
  - qm-ops registers 5 agents with base64 data-URI registration-v1 cards;
  - payout wallets are bound with proofs signed by the wallet keys: EIP-712 for the vendors, and a Kernel ERC-1271 proof (qm-cfo) for Acme's G1 treasury;
  - tops up qm-cfo's gas;
  - qm-cfo gives feedback: MarketData 92, WebResearch 88, Translator 90, ShadyData 20 (tag1 "quality", tag2 "x402");
  - `setReviewers([qm-cfo], "quality")`, then `refresh(id)` for each vendor;
  - writes `deployments/<chain>.agents.json`;
  - idempotent.
- `contracts/test/integration/ERC8004Integration.t.sol`: 11 tests on the real compiled registries.
- `contracts/test/fork/Phase2Fork.t.sol`: real Kernel v3.1, real tUSD8, real registries.
- `scripts/phase2-registries.sh fork|aevum`:
  - modelled on g1.sh: builds the profile, then deploy → register;
  - logs to `contracts/cache/phase2-<chain>.log`;
  - finishes with an on-chain check of owner, wallet and `isVerified` for each agent.

**Modified**
- `contracts/foundry.toml`: `[profile.erc8004]`, `fs_permissions` read access for `./out`, and a NOTE against adding remappings to the default profile.
- `contracts/src/escrow/EngagementEscrow.sol`: bug fix, see below.
- `contracts/test/utils/Mocks.sol`: `MockValidation` now behaves like the real registry.
- `contracts/test/unit/EngagementEscrow.t.sol`: 2 regression tests; fuzzed score bounded to 0..100.
- `contracts/script/DeployQuartermaster.s.sol`: merges into the existing JSON, so a rerun no longer drops the ERC-8004 keys.
- `.github/workflows/ci.yml` (contracts job): `npm ci` in contracts/, the erc8004 profile build, and the Shanghai check on both outputs.
- All three deploy/register scripts skip the JSON write on a dry run (no `--broadcast`). Before this, a simulation silently rewrote the committed `deployments/44005.json`.

## EngagementEscrow bug (fixed)
- **Bug:** the real `validationRequest` stamps `lastUpdate` with response 0, and the escrow treated `lastUpdate != 0` as answered. As soon as the provider filed its request, anyone could call `refund()`, and the fee went back to the buyer before the validator answered.
- **Fix:** a response counts only if it has a non-zero score, a `responseHash` or a `tag`. A bare 0 with neither stays pending and is refunded after the deadline.
- Regression tests cover this both on the mock and on the real registry.

## Results
- Local `forge test --no-match-path 'test/fork/*'`: **62/62 pass**. That includes invariants I1–I7 (256 runs × 16,384 calls each) and the 11 integration tests.
- Fork suite `forge test --match-path 'test/fork/*' --fork-url https://rpc-test.qday.info`: **7/7 pass**.
- Shanghai check:
  - `contracts/out` with `--include lib/delegation-framework/src/ --include lib/erc-8004-contracts/contracts/ --include node_modules/@openzeppelin/`: 80 blobs / 65 files clean;
  - `contracts/out/erc8004`: 36 blobs / 38 files clean.
- `bash scripts/phase2-registries.sh fork` on anvil (port 8561, chain 440050, `--hardfork shanghai`):
  - every transaction has status 0x1;
  - the on-chain check returns verified=true for MarketData, WebResearch and Translator, and false for ShadyData and Acme (no score);
  - Acme's wallet is bound to the G1 Kernel treasury `0xC193…5A68` via ERC-1271;
  - a rerun is a no-op (everything reported as kept / already bound / already given).
- Dry run of `DeployERC8004` against Aevum (read-only): simulation succeeds, estimate 13.53M gas = 0.0135 tQDAY at 1 gwei. Block gas limit is 30M; the largest single transaction is 3.2M.

## Gas (fork receipts, real chain state)
| Operation | Gas |
|---|---:|
| Identity impl / Reputation impl / Validation impl create | 3,208,633 / 2,347,094 / 1,349,303 |
| bootstrap / each proxy / upgradeToAndCall (Identity, others) | 536,314 / 168,612–188,752 / 140,387, ~47,200 |
| VerifiedPayeeRegistry / EngagementEscrow create | 966,646 / 1,071,110 |
| `register(agentURI)` (base64 registration-v1 card, ~500 B) | 460,014–540,372 |
| `register` (short URI, unit test) | 228,775 |
| `setAgentWallet` EIP-712 EOA proof | 50,404 (first: 70,778); unit 16,989 |
| `setAgentWallet` Kernel v3.1 ERC-1271 proof (fork test) | 37,487 |
| `giveFeedback` | ~211,500 |
| `VerifiedPayeeRegistry.setReviewers` / `refresh(id)` | 94,773 / 77,023 |
| 2-link payment, MODE_ERC8004 payee rule, Kernel treasury + real tUSD8 (fork test) | **419,068** |
| same, mock token (unit) | 376,294 |
| `validationResponse` / `escrow.release` against the real registry (unit) | 87,386 / 56,981 |

Whole Phase 2 run: about 10.3M gas (deploy) + 4.3M (agents) ≈ 0.015 tQDAY. The runner requires 0.03 tQDAY on qm-ops.

## For the lead
1. **Aevum run (yours):** `bash scripts/phase2-registries.sh aevum`.
   - qm-ops currently holds about 0.94 tQDAY. The run writes `deployments/44005.json` (merged) and `deployments/44005.agents.json`.
   - It's idempotent, so after a dropped connection just rerun it.
   - The `setAgentWallet` proofs expire 240 s after the simulated block (the registry caps them at 300 s), so a slow broadcast fails at that step; a rerun signs fresh proofs.
2. Record `@openzeppelin/contracts` and `@openzeppelin/contracts-upgradeable` 5.4.0 (MIT) in `NOTICE.md`; the ERC-8004 registries themselves are already covered. That's your file.
3. `.gitignore`: add `deployments/440050.agents.json` and `deployments/31337.agents.json` (fork outputs, untracked right now).
4. Agent endpoints in the cards default to `http://localhost:4100/<agent>` (`QM_VENDOR_BASE_URL`). Once the vendors are hosted, update them with `setAgentURI`.
5. Agent ids start at **0** (Acme = 0, MarketData 1, WebResearch 2, Translator 3, ShadyData 4 on a fresh registry). Off-chain code must not treat 0 as "unset".
6. Validators must post a non-zero `responseHash` (or a tag) to fail work early. A bare 0 only refunds after the deadline.
