/**
 * Kill switches (`POST /api/kill`): one guardian transaction each, on the treasury's BreakerRegistry realm.
 *   tripDelegation   freezes one link and every chain through it (e.g. "Freeze Growth")
 *   quarantineAgent  stops one agent everywhere in the realm
 *   tripRealm        freezes the whole treasury
 * The guardian key signs through the signer's /sign-tx (BreakerRegistry calls only).
 */
import type { Address } from "viem";
import { breakerCalls, type QmContext } from "@quartermaster/sdk";
import type { KillRequest, TxResult } from "@quartermaster/api";
import { assertCanBroadcast } from "./chain";
import type { SignerHub } from "./signers";
import { TxError, sendTx } from "./tx";
import { HttpError, txUrl } from "./util";

export interface KillDeps {
  ctx: QmContext;
  treasury: Address;
  signers: SignerHub;
  live: boolean;
  /** tx URL prefix; null on chains without an explorer (the local fork). */
  explorerTx: string | null;
  onDone?: () => void;
}

export async function kill(d: KillDeps, k: KillRequest): Promise<TxResult> {
  assertCanBroadcast(d.ctx.chainId, d.live, "This kill switch");
  const reason = k.reason.trim() || "frozen from the console";
  const call =
    k.action === "tripDelegation"
      ? breakerCalls.tripDelegation(d.ctx, d.treasury, k.delegationHash as `0x${string}`, reason)
      : k.action === "quarantineAgent"
        ? breakerCalls.quarantineAgent(d.ctx, d.treasury, k.agent as Address, reason)
        : breakerCalls.tripRealm(d.ctx, d.treasury, reason);
  const guardian = await d.signers.get("guardian");
  try {
    const sent = await sendTx(d.ctx.client, d.ctx.chainId, guardian, call);
    d.onDone?.();
    return { tx: sent.hash, explorerUrl: txUrl(d.explorerTx, sent.hash), status: sent.ok ? "sequenced" : "failed", gasUsed: sent.gasUsed.toString() };
  } catch (e) {
    if (e instanceof TxError && e.hash) return { tx: e.hash, explorerUrl: txUrl(d.explorerTx, e.hash), status: "submitted", gasUsed: null };
    const msg = e instanceof Error ? e.message : String(e);
    if (/not.?guardian|NotGuardian/i.test(msg)) throw new HttpError(409, "The guardian key isn't a guardian of this treasury yet (treasury UserOp: BreakerRegistry.setGuardian).");
    throw new HttpError(409, msg);
  }
}
