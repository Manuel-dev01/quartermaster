/** Offline fixtures: the Aevum deployment addresses, test keys derived from labels, and a G1-shaped tree. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ROOT_AUTHORITY,
  TRANSFER_SELECTOR,
  TUSD8,
  caveats,
  delegationHash,
  parseDeployment,
  type Caveat,
  type Delegation,
  type UnsignedDelegation,
} from "@quartermaster/x402-aevum";
import type { Budget } from "@quartermaster/sdk";
import type { PolicyEnv } from "../src/policy";

const here = fileURLToPath(new URL(".", import.meta.url));
export const DEPLOYMENTS = JSON.parse(readFileSync(resolve(here, "../../../deployments/44005.json"), "utf8")) as Record<string, unknown>;
export const dep = parseDeployment(DEPLOYMENTS);
export const CHAIN_ID = 440050;
export const NOW = 1_800_000_000n;
export const FACILITATOR = privateKeyToAccount(keccak256(toHex("quartermaster-test:signer:facilitator"))).address;
export const TREASURY: Address = "0x00000000000000000000000000000000000c0ffe";
export const OTHER_TREASURY: Address = "0x00000000000000000000000000000000000beef0";
export const env: PolicyEnv = { dep, chainId: CHAIN_ID, redeemers: [FACILITATOR], now: () => NOW };

export const key = (label: string) => keccak256(toHex(`quartermaster-test:signer:${label}`));
export const growth = privateKeyToAccount(key("growth"));
export const research = privateKeyToAccount(key("research"));
export const sub = privateKeyToAccount(key("sub"));

let saltN = 1n;
export const salt = () => saltN++;

export function rootGrant(o: { cap?: bigint; expiresAt?: bigint; payee?: boolean; period?: { amount: bigint; periodSeconds: bigint } } = {}): Delegation {
  const cav: Caveat[] = [
    caveats.allowedTargets(dep.AllowedTargetsEnforcer, [TUSD8.address]),
    caveats.allowedMethods(dep.AllowedMethodsEnforcer, [TRANSFER_SELECTOR]),
    caveats.valueLte(dep.ValueLteEnforcer, 0n),
    caveats.erc20TransferAmount(dep.ERC20TransferAmountEnforcer, TUSD8.address, o.cap ?? 10_000_000n),
    caveats.timestamp(dep.TimestampEnforcer, 0n, o.expiresAt ?? NOW + 30n * 86_400n),
    caveats.circuitBreaker(dep.CircuitBreakerEnforcer, TREASURY),
  ];
  if (o.period) cav.push(periodCaveat(o.period.amount, o.period.periodSeconds));
  if (o.payee !== false) cav.push(caveats.verifiedPayeeErc8004(dep.VerifiedPayeeEnforcer, DEPLOYMENTS.VerifiedPayeeRegistry as Address, 70, 1n, 0));
  return { delegate: growth.address, delegator: TREASURY, authority: ROOT_AUTHORITY, caveats: cav, salt: salt(), signature: "0x00" };
}

export function periodCaveat(amount: bigint, periodSeconds: bigint): Caveat {
  const h = (v: bigint) => v.toString(16).padStart(64, "0");
  return { enforcer: dep.ERC20PeriodTransferEnforcer, terms: `${TUSD8.address.toLowerCase()}${h(amount)}${h(periodSeconds)}${h(NOW - 60n)}` as Hex, args: "0x" };
}

/** A redelegation `parent.delegate → delegate` with the SDK's caveats. */
export function child(parent: Delegation, delegate: Address, o: { cap?: bigint | null; expiresAt?: bigint | null; realm?: Address | null; extra?: Caveat[]; token?: Address } = {}): UnsignedDelegation {
  const cav: Caveat[] = [];
  if (o.cap !== null) cav.push(caveats.erc20TransferAmount(dep.ERC20TransferAmountEnforcer, o.token ?? TUSD8.address, o.cap ?? 1_000_000n));
  if (o.expiresAt !== null) cav.push(caveats.timestamp(dep.TimestampEnforcer, 0n, o.expiresAt ?? NOW + 86_400n));
  if (o.realm !== null) cav.push(caveats.circuitBreaker(dep.CircuitBreakerEnforcer, o.realm ?? TREASURY));
  cav.push(...(o.extra ?? []));
  return { delegate, delegator: parent.delegate, authority: delegationHash(parent), caveats: cav, salt: salt() };
}

/** A single-use payment leaf to the facilitator, shaped like createErc7710Payment's. */
export function leaf(parent: Delegation, amount: bigint, o: { realm?: Address } = {}): UnsignedDelegation {
  return {
    delegate: FACILITATOR,
    delegator: parent.delegate,
    authority: delegationHash(parent),
    caveats: [
      caveats.erc20TransferAmount(dep.ERC20TransferAmountEnforcer, TUSD8.address, amount),
      caveats.redeemer(dep.RedeemerEnforcer, [FACILITATOR]),
      caveats.limitedCalls(dep.LimitedCallsEnforcer, 1n),
      caveats.purposeTag(dep.PurposeTagEnforcer, keccak256(toHex("purpose"))),
      caveats.circuitBreaker(dep.CircuitBreakerEnforcer, o.realm ?? TREASURY),
    ],
    salt: salt(),
  };
}

export const signed = (d: UnsignedDelegation): Delegation => ({ ...d, signature: "0x00" });

export function okBudget(remaining = 5_000_000n): Budget {
  return { links: [], remaining, spendable: true };
}
export function blockedBudget(blockedBy: string): Budget {
  return { links: [], remaining: 5_000_000n, spendable: false, blockedBy };
}
