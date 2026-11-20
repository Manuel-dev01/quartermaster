/**
 * S1 follow-up: why does https://bundler.qday.info reject our UserOps with "op code validation error"?
 * Sends one UserOp from an ALREADY-DEPLOYED Kernel v3.1 (no initCode) so a factory problem and a validation
 * problem can be told apart, and prints the bundler's full JSON-RPC error.
 * Usage: tsx src/debug-bundler.ts <kernel> <ownerAddress> <sign-cmd>
 *   The UserOp hash is signed by an external command (cast + the owner's keystore), so no key enters this process:
 *   SIGN_CMD="cast wallet sign --no-hash {hash} --keystore … --password-file …"
 */
import { execSync } from "node:child_process";
import { createPublicClient, encodeFunctionData, erc20Abi, http, toHex, type Address, type Hex } from "viem";
import { getUserOperationHash } from "viem/account-abstraction";

const RPC = "https://rpc-test.qday.info";
const BUNDLER = process.env.BUNDLER_URL ?? "https://bundler.qday.info";
const EP: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const TUSD8: Address = "0x456569838f1d43009A91ebA4263147Afd7233483";
const [kernel, owner] = process.argv.slice(2) as [Address, Address];
const signCmd = process.env.SIGN_CMD!;

const client = createPublicClient({ transport: http(RPC) });
async function bundler(method: string, params: unknown[]) {
  const r = await fetch(BUNDLER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return r.json() as Promise<{ result?: any; error?: { code: number; message: string; data?: unknown } }>;
}

async function main() {
  const nonce = (await client.readContract({
    address: EP,
    abi: [{ type: "function", name: "getNonce", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint192" }], outputs: [{ type: "uint256" }] }],
    functionName: "getNonce",
    args: [kernel, 0n],
  })) as bigint;
  // Kernel execute(single): a 0-value tUSD8 transfer of 0 to the owner
  const inner = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [owner, 0n] });
  const callData = encodeFunctionData({
    abi: [{ type: "function", name: "execute", stateMutability: "payable", inputs: [{ type: "bytes32" }, { type: "bytes" }], outputs: [] }],
    functionName: "execute",
    args: [toHex(0, { size: 32 }), `${TUSD8}${"0".repeat(64)}${inner.slice(2)}` as Hex],
  });
  const fee = 1_000_000_000n;
  const op = {
    sender: kernel,
    nonce,
    callData,
    callGasLimit: 120_000n,
    verificationGasLimit: 200_000n,
    preVerificationGas: 60_000n,
    maxFeePerGas: fee,
    maxPriorityFeePerGas: fee,
    signature: ("0x" + "ff".repeat(65)) as Hex, // dummy for estimation
  };
  const rpcOp = (o: typeof op) => ({
    sender: o.sender,
    nonce: toHex(o.nonce),
    callData: o.callData,
    callGasLimit: toHex(o.callGasLimit),
    verificationGasLimit: toHex(o.verificationGasLimit),
    preVerificationGas: toHex(o.preVerificationGas),
    maxFeePerGas: toHex(o.maxFeePerGas),
    maxPriorityFeePerGas: toHex(o.maxPriorityFeePerGas),
    signature: o.signature,
  });
  const est = await bundler("eth_estimateUserOperationGas", [rpcOp(op), EP]);
  console.log("estimate:", JSON.stringify(est.result ?? est.error));
  if (est.result) {
    op.callGasLimit = BigInt(est.result.callGasLimit);
    op.verificationGasLimit = BigInt(est.result.verificationGasLimit) * 2n;
    op.preVerificationGas = BigInt(est.result.preVerificationGas) + 5_000n;
  }
  const hash = getUserOperationHash({ userOperation: { ...op }, entryPointAddress: EP, entryPointVersion: "0.7", chainId: 44005 });
  op.signature = execSync(signCmd.replace("{hash}", hash), { encoding: "utf8" }).trim() as Hex;
  const sent = await bundler("eth_sendUserOperation", [rpcOp(op), EP]);
  console.log("send:", JSON.stringify(sent.result ?? sent.error, null, 1));
  if (sent.result) {
    for (let i = 0; i < 40; i++) {
      const rc = await bundler("eth_getUserOperationReceipt", [sent.result]);
      if (rc.result) {
        console.log(`mined: success=${rc.result.success} tx ${rc.result.receipt.transactionHash} gas ${BigInt(rc.result.actualGasUsed)}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    console.log("not mined within 80 s");
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
