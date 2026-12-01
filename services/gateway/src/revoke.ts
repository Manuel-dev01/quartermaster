/**
 * Revoke a delegation for good (`POST /api/revoke`, admin; additive). DelegationManager.disableDelegation must be sent
 * by the delegation's delegator, so the gateway can revoke only links whose delegator's key it holds:
 *   treasury  the demo treasury's own grants: one treasury UserOp (Kernel execute → DM.disableDelegation), signed by
 *             the CFO (Kernel owner) and relayed by the ops key, the same path as the kill-switch undo (reset.ts)
 *   issuer    judge-sandbox sessions: the sandbox issuer key sends disableDelegation itself, a legacy tx through the
 *             signer's /sign-tx under its narrow tx policy (deploy/config/signer-policies.json)
 * Any other delegator (an agent's own key, a visitor treasury's owner) is refused in plain language.
 *
 * The full Delegation is found by hash in the registry, which the sandbox (root and sessions), the approvals store
 * and the indexer's RedeemedDelegation events all feed; the feeds are re-synced once before giving up. The signature
 * isn't part of the hash, so a link the indexer saw (signature "0x") revokes just as well.
 *
 * Status: signed → submitted → sequenced. Never retried blindly: a broadcast that errors after signing is reported
 * by its hash ("submitted"), and the tree's revoked status (DM.disabledDelegations, via getBudget) is the truth.
 */
import { isAddressEqual, type Address, type Hex } from "viem";
import { revokeCall, type QmContext } from "@quartermaster/sdk";
import { delegationHash, delegationManagerAbi, revertReason, type Delegation } from "@quartermaster/x402-aevum";
import type { TxResult } from "@quartermaster/api";
import { assertCanBroadcast } from "./chain";
import type { Registry } from "./registry";
import { sendTreasuryCall, type ResetDeps } from "./reset";
import type { SignerHub } from "./signers";
import { TxError, sendTx, simulate } from "./tx";
import { HttpError, short, txUrl } from "./util";

export type RevokeBy = "treasury" | "issuer";

export interface RevokeDeps {
  ctx: QmContext;
  /** The demo treasury (its owner key, the CFO, is in the signer). */
  treasury: Address;
  registry: Registry;
  signers: SignerHub;
  live: boolean;
  explorerTx: string | null;
  /** The sandbox issuer's address (the delegate of the sandbox root), when the sandbox is set up. */
  issuer: () => Address | undefined;
  /** Re-sync the registry's feeds (indexer, approvals) before giving up on an unknown hash. */
  resync?: () => Promise<void>;
  onDone?: () => void;
}

/** Who can revoke a link with `delegator` through this gateway, or null. */
export function revokeByFor(delegator: Address, treasury: Address, issuer: Address | undefined): RevokeBy | null {
  if (isAddressEqual(delegator, treasury)) return "treasury";
  if (issuer && isAddressEqual(delegator, issuer)) return "issuer";
  return null;
}

const revokedKey = (hash: Hex) => `revoke:${hash.toLowerCase()}`;
/** The disableDelegation tx the gateway sent for `hash`, if any. */
export const revokedTxOf = (registry: Registry, hash: Hex): Hex | null => (registry.getKv(revokedKey(hash)) as Hex | undefined) ?? null;

async function findDelegation(d: RevokeDeps, hash: Hex): Promise<Delegation | undefined> {
  const hit = d.registry.get(hash)?.delegation;
  if (hit) return hit;
  await d.resync?.().catch(() => undefined);
  return d.registry.get(hash)?.delegation;
}

export async function revoke(d: RevokeDeps, hashIn: string): Promise<TxResult> {
  const { ctx } = d;
  const hash = hashIn.toLowerCase() as Hex;
  assertCanBroadcast(ctx.chainId, d.live, "Revoking this budget");
  const del = await findDelegation(d, hash);
  if (!del) throw new HttpError(404, "The gateway doesn't know that delegation, so it can't build the revocation. Nothing was sent.");
  if (delegationHash(del).toLowerCase() !== hash) throw new HttpError(500, "The stored delegation doesn't match its hash; this is a bug. Nothing was sent.");
  const by = revokeByFor(del.delegator, d.treasury, d.issuer());
  if (!by)
    throw new HttpError(403, `Only the delegator (${short(del.delegator)}) can revoke this budget, and the gateway doesn't hold that key. Freeze it instead: a guardian can stop it in one transaction.`);
  const dm = ctx.dep.KernelDelegationManager;
  const disabled = (await ctx.client.readContract({ address: dm, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [hash] })) as boolean;
  if (disabled) throw new HttpError(409, "This budget is already revoked. Nothing was sent.");
  const call = revokeCall(ctx, del);
  // the inner call as the delegator would make it: a handleOps simulation alone wouldn't see a revert inside the op
  const why = await simulate(ctx.client, del.delegator, call);
  if (why) throw new HttpError(422, `Revoking this budget would fail: ${plain(why)} Nothing was sent.`);

  let result: TxResult;
  if (by === "treasury") {
    const rd: ResetDeps = { ctx, treasury: d.treasury, signers: d.signers, live: d.live, explorerTx: d.explorerTx };
    result = await sendTreasuryCall(rd, { target: call.to, value: 0n, callData: call.data }, "Revoking this budget");
  } else {
    const issuer = await d.signers.get("issuer");
    if (!isAddressEqual(issuer.address, del.delegator)) throw new HttpError(503, "The signer's sandbox key isn't this session's issuer. Nothing was sent.");
    try {
      const sent = await sendTx(ctx.client, ctx.chainId, issuer, call);
      result = { tx: sent.hash, explorerUrl: txUrl(d.explorerTx, sent.hash), status: sent.ok ? "sequenced" : "failed", gasUsed: sent.gasUsed.toString() };
    } catch (e) {
      if (e instanceof TxError && e.hash) result = { tx: e.hash, explorerUrl: txUrl(d.explorerTx, e.hash), status: "submitted", gasUsed: null };
      else throw new HttpError(502, `Revoking this session couldn't be sent: ${issuerError(e)}`);
    }
  }
  if (result.status !== "failed") d.registry.setKv(revokedKey(hash), result.tx);
  d.onDone?.();
  return result;
}

function plain(why: string): string {
  if (/AlreadyDisabled/.test(why)) return "it's already revoked.";
  if (/InvalidDelegator/.test(why)) return "only the delegator can revoke it.";
  return `${why}.`;
}

function issuerError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/tx-not-allowed|isn't allowed to sign transactions/.test(m)) return "the signer doesn't let the sandbox key send transactions yet (add its tx policy: deploy/config/signer-policies.json).";
  if (/insufficient funds|gas required exceeds/i.test(m)) return "the sandbox key has no tQDAY for gas.";
  return revertReason(e) ?? m;
}

