/**
 * Phase 6 evidence helpers: qm-* testnet keystores used through Foundry's `cast` (the key is decrypted inside the cast
 * process only; this process sees addresses, signatures and signed transactions), treasury UserOps relayed with
 * `EntryPoint.handleOps`, and an append-only results file so a re-run never repeats a broadcast.
 *
 * Env: QM_RPC (default Aevum), QM_P6_OUT (results JSON; default docs/evidence/phase6-<chain>.json).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  pad,
  parseEventLogs,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionSerializableLegacy,
} from "viem";
import { createContext, type QmContext } from "@quartermaster/sdk";
import { ENTRY_POINT, entryPointAbi, kernelAbi, pack, type UserOpJson } from "../../src/setup";
import { sendTx, simulate, type Call, type SentTx, type TxKey } from "../../src/tx";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const RPC = process.env.QM_RPC ?? "https://rpc-test.qday.info";
export const EXPLORER_TX = "https://explorer-test.qday.info/tx/";
export const HANDLE_OPS_GAS = 1_000_000n;
const BATCH_MODE = pad("0x01", { dir: "right", size: 32 });

export interface CastKey extends TxKey {
  name: string;
  /** Raw-hash ECDSA signature (no EIP-191 prefix). */
  sign(args: { hash: Hex }): Promise<Hex>;
}

/** A qm-* keystore driven through cast. Only the keystore and password-file *paths* are handled here. */
export function castKey(name: string, chainId: number): CastKey {
  if (!/^qm-[a-z0-9-]+$/.test(name)) throw new Error(`Not a qm-* testnet key name: ${name}`);
  if (name === "qm-relayer") throw new Error("The relayer key belongs to the live facilitator; it is never used here.");
  const ks = join(REPO, ".secrets", "keystores", name);
  const pw = join(REPO, ".secrets", `${name}.pw`);
  if (!existsSync(ks) || !existsSync(pw)) throw new Error(`No keystore/password file for ${name}.`);
  const flags = ["--keystore", ks, "--password-file", pw];
  const cast = (args: string[]) => execFileSync("cast", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const address = getAddress(cast(["wallet", "address", ...flags]));
  return {
    name,
    address,
    sign: async ({ hash }) => cast(["wallet", "sign", "--no-hash", hash, ...flags]) as Hex,
    signTransaction: async (tx: TransactionSerializableLegacy & { chainId: number; nonce: number; to: Address }) =>
      cast([
        "mktx",
        "--legacy",
        "--chain",
        String(chainId),
        "--rpc-url",
        RPC,
        "--nonce",
        String(tx.nonce),
        "--gas-price",
        String(tx.gasPrice ?? 1_000_000_000n),
        "--gas-limit",
        String(tx.gas ?? 300_000n),
        ...flags,
        tx.to,
        tx.data ?? "0x",
      ]) as Hex,
  };
}

export async function context(): Promise<QmContext> {
  const client = createPublicClient({ transport: http(RPC, { retryCount: 5, retryDelay: 2_000, timeout: 60_000 }) }) as PublicClient;
  const chainId = await client.getChainId();
  // a local fork of Aevum (440050) is rehearsed against the live contracts it forked, not deployments/440050.json
  const file = chainId === 440050 ? "44005.json" : `${chainId}.json`;
  const deployments = JSON.parse(readFileSync(join(REPO, "deployments", file), "utf8")) as Record<string, unknown>;
  return createContext({ rpcUrl: RPC, deployments, client, chainId });
}

// ---------------------------------------------------------------- results file (idempotency across re-runs)

export interface EvidenceRow {
  item: string;
  tx: Hex;
  block: number;
  gasUsed: string;
  from: Address;
  to: Address | null;
  proves: string;
  status: "success" | "reverted";
  extra?: Record<string, unknown>;
  at: string;
}

export function outFile(chainId: number): string {
  return process.env.QM_P6_OUT ?? join(REPO, "docs", "evidence", `phase6-${chainId}.json`);
}

export function loadRows(chainId: number): EvidenceRow[] {
  const f = outFile(chainId);
  return existsSync(f) ? ((JSON.parse(readFileSync(f, "utf8")) as { rows: EvidenceRow[] }).rows ?? []) : [];
}

export function done(chainId: number, item: string): EvidenceRow | undefined {
  return loadRows(chainId).find((r) => r.item === item && r.status === "success");
}

export function record(chainId: number, row: Omit<EvidenceRow, "at">): EvidenceRow {
  const rows = loadRows(chainId).filter((r) => !(r.item === row.item && r.tx === row.tx));
  const full = { ...row, at: new Date().toISOString() };
  rows.push(full);
  writeFileSync(outFile(chainId), `${JSON.stringify({ chainId, explorer: chainId === 44005 ? EXPLORER_TX : null, rows }, null, 2)}\n`);
  console.log(`  recorded ${row.item}: ${row.tx} (block ${row.block}, gas ${row.gasUsed}, ${row.status})`);
  return full;
}

export async function recordTx(ctx: QmContext, item: string, tx: Hex, proves: string, extra?: Record<string, unknown>): Promise<EvidenceRow> {
  const r = await ctx.client.waitForTransactionReceipt({ hash: tx, timeout: 180_000, pollingInterval: 1_000 });
  return record(ctx.chainId, {
    item,
    tx,
    block: Number(r.blockNumber),
    gasUsed: r.gasUsed.toString(),
    from: getAddress(r.from),
    to: r.to ? getAddress(r.to) : null,
    proves,
    status: r.status,
    extra,
  });
}

// ---------------------------------------------------------------- transactions

export async function send(ctx: QmContext, key: CastKey, call: Call, gas?: bigint): Promise<SentTx> {
  return sendTx(ctx.client, ctx.chainId, key, call, {
    gas,
    onStatus: (stage, hash) => console.log(`  ${stage}: ${hash}`),
    receiptTimeoutMs: 180_000,
  });
}

export interface OpCall {
  target: Address;
  value: bigint;
  callData: Hex;
}

/** An unsigned v0.7 UserOp from Kernel `sender` (root validator, nonce key 0) executing `calls` as a batch. */
export async function kernelUserOp(
  ctx: QmContext,
  sender: Address,
  calls: OpCall[],
  gas: { call?: bigint; verification?: bigint; preVerification?: bigint } = {},
  init?: { factory: Address; factoryData: Hex },
): Promise<UserOpJson> {
  const callData = encodeFunctionData({
    abi: kernelAbi,
    functionName: "execute",
    args: [
      BATCH_MODE,
      encodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }], [calls]),
    ],
  });
  const nonce = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getNonce", args: [sender, 0n] });
  return {
    sender,
    nonce: toHex(nonce),
    factory: init?.factory ?? null,
    factoryData: init?.factoryData ?? null,
    callData,
    callGasLimit: toHex(gas.call ?? 300_000n),
    verificationGasLimit: toHex(gas.verification ?? 300_000n),
    preVerificationGas: toHex(gas.preVerification ?? 60_000n),
    maxFeePerGas: "0x0",
    maxPriorityFeePerGas: "0x0",
    paymaster: null,
    paymasterData: null,
    signature: "0x",
    entryPoint: ENTRY_POINT,
    chainId: ctx.chainId,
  };
}

/**
 * Sign `op` with the Kernel owner (raw userOpHash) and relay it with `handleOps` from `relayer`. The inner calls are
 * simulated as the Kernel first (a handleOps simulation alone doesn't surface a revert inside the op). Throws when the
 * op's own execution fails (UserOperationEvent.success == false), after recording nothing.
 */
export async function relayUserOp(ctx: QmContext, op: UserOpJson, owner: CastKey, relayer: CastKey, inner: OpCall[]): Promise<{ sent: SentTx; userOpHash: Hex }> {
  if (!op.factory) {
    for (const c of inner) {
      const why = await simulate(ctx.client, op.sender, { to: c.target, data: c.callData });
      if (why) throw new Error(`The treasury call to ${c.target} would revert: ${why}. Nothing was sent.`);
    }
  }
  const userOpHash = await ctx.client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getUserOpHash", args: [pack(op)] });
  const signature = await owner.sign({ hash: userOpHash });
  const call = { to: ENTRY_POINT, data: encodeFunctionData({ abi: entryPointAbi, functionName: "handleOps", args: [[pack(op, signature)], relayer.address] }) };
  const sent = await send(ctx, relayer, call, HANDLE_OPS_GAS);
  const ev = parseEventLogs({ abi: entryPointAbi, eventName: "UserOperationEvent", logs: sent.receipt.logs }).find(
    (e) => e.args.userOpHash.toLowerCase() === userOpHash.toLowerCase(),
  );
  if (!sent.ok || !ev?.args.success) throw new Error(`handleOps ${sent.hash} landed but the UserOp failed (tx ok=${sent.ok}, op success=${ev?.args.success}).`);
  console.log(`  userOp ${userOpHash} ok (actualGasUsed ${ev.args.actualGasUsed})`);
  return { sent, userOpHash };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const tusd = (atomic: bigint) => `${Number(atomic) / 1e6} tUSD8`;
