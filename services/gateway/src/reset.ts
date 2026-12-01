/**
 * Undo a kill switch (`POST /api/kill/reset`, admin; additive), for demo resets.
 *
 * BreakerRegistry's resets (resetDelegation, releaseAgent, resetRealm) act on `msg.sender`'s realm, so the treasury
 * itself must call them: one ERC-4337 v0.7 UserOp from the demo Kernel v3.1 treasury (root ECDSA validator, nonce key
 * 0). The CFO key (the Kernel's owner) signs the userOpHash through the signer's raw-hash route; the gateway's ops key
 * relays `EntryPoint.handleOps` through the signer's narrow /sign-tx, with an explicit gas limit, the same path as the
 * setup wizard. Gas prices in the op are 0, so the treasury needs no deposit: the ops relayer pays the outer tx.
 *
 * Status: signed → submitted → sequenced (the receipt). Never retried blindly: a broadcast that errors is reported by
 * its hash ("submitted"), and the caller checks the explorer or the tree before trying again.
 */
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseEventLogs, toHex, type Address, type Hex } from "viem";
import type { QmContext } from "@quartermaster/sdk";
import type { ResetRequest, TxResult } from "@quartermaster/api";
import { assertCanBroadcast } from "./chain";
import { ENTRY_POINT, HANDLE_OPS_GAS, entryPointAbi, kernelAbi, pack, type UserOpJson } from "./setup";
import type { SignerHub } from "./signers";
import { TxError, sendTx, simulate } from "./tx";
import { HttpError, txUrl } from "./util";

/** The realm-only resets (the SDK's ABI doesn't carry resetRealm). */
export const breakerResetAbi = parseAbi(["function resetDelegation(bytes32 delegationHash)", "function releaseAgent(address agent)", "function resetRealm()"]);

const BATCH_MODE = "0x0100000000000000000000000000000000000000000000000000000000000000" as Hex;
const VERIFICATION_GAS = 300_000n;
const CALL_GAS = 200_000n;
const PRE_VERIFICATION_GAS = 60_000n;

export interface ResetDeps {
  ctx: QmContext;
  treasury: Address;
  signers: SignerHub;
  live: boolean;
  /** tx URL prefix; null on chains without an explorer (the local fork). */
  explorerTx: string | null;
  onDone?: () => void;
}

/** The BreakerRegistry call the treasury makes for `r`. */
export function resetCall(ctx: QmContext, r: ResetRequest): { target: Address; value: bigint; callData: Hex } {
  const callData =
    r.action === "resetDelegation"
      ? encodeFunctionData({ abi: breakerResetAbi, functionName: "resetDelegation", args: [r.delegationHash as Hex] })
      : r.action === "releaseAgent"
        ? encodeFunctionData({ abi: breakerResetAbi, functionName: "releaseAgent", args: [r.agent as Address] })
        : encodeFunctionData({ abi: breakerResetAbi, functionName: "resetRealm" });
  return { target: ctx.breakerRegistry, value: 0n, callData };
}

/** The unsigned treasury UserOp (Kernel execute, batch of one) for `r`. */
export async function resetUserOp(d: Pick<ResetDeps, "ctx" | "treasury">, r: ResetRequest): Promise<UserOpJson> {
  return treasuryUserOp(d, resetCall(d.ctx, r));
}

/** The unsigned treasury UserOp (Kernel execute, batch of one) for one call from the treasury. */
export async function treasuryUserOp(d: Pick<ResetDeps, "ctx" | "treasury">, call: { target: Address; value: bigint; callData: Hex }): Promise<UserOpJson> {
  const { ctx } = d;
  const code = await ctx.client.getCode({ address: d.treasury });
  if (!code || code === "0x") throw new HttpError(409, `The treasury ${d.treasury} has no code on this chain, so it can't send this transaction.`);
  const callData = encodeFunctionData({
    abi: kernelAbi,
    functionName: "execute",
    args: [BATCH_MODE, encodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }], [[call]])],
  });
  const nonce = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getNonce", args: [d.treasury, 0n] });
  return {
    sender: d.treasury,
    nonce: toHex(nonce),
    factory: null,
    factoryData: null,
    callData,
    callGasLimit: toHex(CALL_GAS),
    verificationGasLimit: toHex(VERIFICATION_GAS),
    preVerificationGas: toHex(PRE_VERIFICATION_GAS),
    maxFeePerGas: "0x0",
    maxPriorityFeePerGas: "0x0",
    paymaster: null,
    paymasterData: null,
    signature: "0x",
    entryPoint: ENTRY_POINT,
    chainId: ctx.chainId,
  };
}

const WHAT: Record<ResetRequest["action"], string> = { resetDelegation: "Unfreezing this branch", releaseAgent: "Releasing this agent", resetRealm: "Unfreezing the treasury" };

export async function resetBreaker(d: ResetDeps, r: ResetRequest): Promise<TxResult> {
  assertCanBroadcast(d.ctx.chainId, d.live, WHAT[r.action]);
  return sendTreasuryCall(d, resetCall(d.ctx, r), WHAT[r.action]);
}

/**
 * One call from the demo treasury: a UserOp the CFO (Kernel owner) signs and the ops key relays through handleOps.
 * Simulated first; a broadcast that errors after signing is reported as "submitted" with its hash, never retried.
 * `what` starts the plain-language messages ("Revoking this budget would fail: …").
 */
export async function sendTreasuryCall(d: ResetDeps, target: { target: Address; value: bigint; callData: Hex }, what: string): Promise<TxResult> {
  const { ctx } = d;
  const [cfo, ops] = await Promise.all([d.signers.get("cfo"), d.signers.get("ops")]);
  const op = await treasuryUserOp(d, target);
  const hash = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getUserOpHash", args: [pack(op)] });
  let signature: Hex;
  try {
    signature = await cfo.sign({ hash });
  } catch (e) {
    throw new HttpError(503, `The CFO key couldn't sign this treasury operation: ${e instanceof Error ? e.message : String(e)}`);
  }
  const call = { to: ENTRY_POINT, data: encodeFunctionData({ abi: entryPointAbi, functionName: "handleOps", args: [[pack(op, signature)], ops.address] }) };
  const why = await simulate(ctx.client, ops.address, call, HANDLE_OPS_GAS);
  if (why) throw new HttpError(422, `${what} would fail: ${why}. Nothing was sent.`);
  try {
    const sent = await sendTx(ctx.client, ctx.chainId, ops, call, { gas: HANDLE_OPS_GAS });
    const ev = parseEventLogs({ abi: entryPointAbi, eventName: "UserOperationEvent", logs: sent.receipt.logs }).find((e) => e.args.userOpHash.toLowerCase() === hash.toLowerCase());
    const ok = sent.ok && Boolean(ev?.args.success);
    d.onDone?.();
    return { tx: sent.hash, explorerUrl: txUrl(d.explorerTx, sent.hash), status: ok ? "sequenced" : "failed", gasUsed: sent.gasUsed.toString() };
  } catch (e) {
    if (e instanceof TxError && e.hash) return { tx: e.hash, explorerUrl: txUrl(d.explorerTx, e.hash), status: "submitted", gasUsed: null };
    throw new HttpError(502, `${what} couldn't be sent: ${e instanceof Error ? e.message : String(e)}`);
  }
}
