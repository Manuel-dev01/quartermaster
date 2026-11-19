/**
 * S1: Kernel v3.1 account through the ZeroDev SDK with useMetaFactory: false (the meta-factory isn't deployed
 * on Aevum), deployed and used in one UserOp that sends tUSD8, through an ERC-4337 bundler.
 *
 * Modes:
 *   fork      local `scripts/fork.sh` + local Alto (scripts/run-alto-fork.sh). Self-funds via anvil cheats.
 *   estimate  real Aevum + https://bundler.qday.info: build, sign and gas-estimate the UserOp. Sends nothing.
 *   aevum     real Aevum: prints a fresh Kernel address, waits for you to fund it, then sends the UserOp.
 *
 * The Kernel owner is a fresh random key that lives only in this process's memory (it never touches disk and
 * holds nothing once the run ends). Usage: tsx src/userop.ts <fork|estimate|aevum> [payee]
 */
import { signerToEcdsaValidator } from "@zerodev/ecdsa-validator";
import { createKernelAccount, createKernelAccountClient } from "@zerodev/sdk";
import { getEntryPoint, KERNEL_V3_1 } from "@zerodev/sdk/constants";
import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  http,
  parseEther,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const TUSD8: Address = "0x456569838f1d43009A91ebA4263147Afd7233483";
const TUSD8_MASTER_MINTER: Address = "0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1";
const KERNEL_FACTORY: Address = "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419";
// 0.001 tUSD8; the zero-spend estimate uses 0 (FiatToken allows it) because a fresh account holds no tUSD8.
const AMOUNT = process.argv[2] === "estimate" ? 0n : 1_000n;

const mode = (process.argv[2] ?? "fork") as "fork" | "estimate" | "aevum";
const net =
  mode === "fork"
    ? { id: 440050, rpc: "http://127.0.0.1:8555", bundler: process.env.BUNDLER_URL ?? "http://127.0.0.1:4337" }
    : { id: 44005, rpc: "https://rpc-test.qday.info", bundler: process.env.BUNDLER_URL ?? "https://bundler.qday.info" };

const chain = defineChain({
  id: net.id,
  name: mode === "fork" ? "Aevum fork (local)" : "QDay Aevum Testnet",
  nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [net.rpc] } },
});
const publicClient = createPublicClient({ chain, transport: http(net.rpc) }) as PublicClient;
const entryPoint = getEntryPoint("0.7");

/** Rundler (QDay's bundler) exposes rundler_maxPriorityFeePerGas; Alto and others don't. */
async function feesPerGas() {
  const block = await publicClient.getBlock();
  const base = block.baseFeePerGas ?? 0n;
  let priority = 1_000_000_000n;
  try {
    const res = await fetch(net.bundler, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "rundler_maxPriorityFeePerGas", params: [] }),
    });
    const j = (await res.json()) as { result?: Hex };
    if (j.result) priority = BigInt(j.result);
  } catch {
    /* not Rundler: keep 1 gwei */
  }
  // Aevum is a legacy-tx chain (QDay's tooling and faucet send type 0), so bundlers price UserOps like a gas
  // price: Alto in legacy mode rejects priority != max. Pay one flat price ≥ the node's gas price and ≥ the
  // bundler's minimum priority fee.
  const gasPrice = await publicClient.getGasPrice();
  const flat = [gasPrice, base + priority, priority].reduce((a, b) => (a > b ? a : b));
  return { maxPriorityFeePerGas: flat, maxFeePerGas: flat };
}

async function anvil(method: string, params: unknown[]) {
  const res = await fetch(net.rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = (await res.json()) as { error?: { message: string }; result?: unknown };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

async function forkFund(to: Address) {
  if ((await publicClient.getChainId()) !== 440050) throw new Error("Refusing to use anvil cheats off the local fork.");
  await anvil("anvil_setBalance", [to, "0x16345785D8A0000"]); // 0.1
  await anvil("anvil_impersonateAccount", [TUSD8_MASTER_MINTER]);
  await anvil("anvil_setBalance", [TUSD8_MASTER_MINTER, "0xDE0B6B3A7640000"]);
  const send = (data: Hex) => anvil("eth_sendTransaction", [{ from: TUSD8_MASTER_MINTER, to: TUSD8, data }]);
  await send(
    encodeFunctionData({
      abi: [{ type: "function", name: "configureMinter", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }],
      functionName: "configureMinter",
      args: [TUSD8_MASTER_MINTER, 10n ** 15n],
    }),
  );
  await send(
    encodeFunctionData({
      abi: [{ type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] }],
      functionName: "mint",
      args: [to, 10_000n],
    }),
  );
}

async function main() {
  const owner = privateKeyToAccount(generatePrivateKey());
  const ecdsaValidator = await signerToEcdsaValidator(publicClient, { signer: owner, entryPoint, kernelVersion: KERNEL_V3_1 });
  const account = await createKernelAccount(publicClient, {
    plugins: { sudo: ecdsaValidator },
    entryPoint,
    kernelVersion: KERNEL_V3_1,
    useMetaFactory: false, // Aevum has the v3.1 factory but not the meta-factory
    factoryAddress: KERNEL_FACTORY,
  });
  const payee = (process.argv[3] as Address | undefined) ?? owner.address;
  console.log(`mode ${mode} · chain ${net.id} · bundler ${net.bundler}`);
  console.log(`Kernel v3.1 (counterfactual): ${account.address}  owner (ephemeral): ${owner.address}`);

  const kernelClient = createKernelAccountClient({
    account,
    chain,
    client: publicClient,
    bundlerTransport: http(net.bundler),
    userOperation: { estimateFeesPerGas: feesPerGas },
  });
  const callData = await account.encodeCalls([
    { to: TUSD8, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [payee, AMOUNT] }) },
  ]);

  if (mode === "fork") await forkFund(account.address);
  if (mode === "aevum") {
    console.log(`\nFund it from your keystore (in another terminal), then this script continues:`);
    console.log(`  cast send ${account.address} --value 0.003ether --legacy --rpc-url ${net.rpc} --account qm-deployer`);
    console.log(`  cast send ${TUSD8} "transfer(address,uint256)" ${account.address} ${AMOUNT} --legacy --rpc-url ${net.rpc} --account qm-deployer`);
    for (;;) {
      const [native, tusd] = await Promise.all([
        publicClient.getBalance({ address: account.address }),
        publicClient.readContract({ address: TUSD8, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }),
      ]);
      if (native >= parseEther("0.002") && tusd >= AMOUNT) break;
      process.stdout.write(`  waiting… tQDAY ${formatUnits(native, 18)} · tUSD8 ${formatUnits(tusd, 6)}\r`);
      await new Promise((r) => setTimeout(r, 3000));
    }
    console.log("\nfunded.");
  }

  const t0 = performance.now();
  const prepared = await kernelClient.prepareUserOperation({ callData });
  console.log(
    `estimate: preVerification ${prepared.preVerificationGas} · verification ${prepared.verificationGasLimit} · call ${prepared.callGasLimit} · maxFee ${prepared.maxFeePerGas} (${Math.round(performance.now() - t0)} ms)`,
  );
  console.log(`initCode factory: ${prepared.factory ?? "(already deployed)"}`);
  if (mode === "estimate") {
    console.log("Estimate only: nothing was sent.");
    return;
  }

  const t1 = performance.now();
  const userOpHash = await kernelClient.sendUserOperation({ callData });
  console.log(`status: signed → submitted  userOpHash ${userOpHash}`);
  const receipt = await kernelClient.waitForUserOperationReceipt({ hash: userOpHash, timeout: 120_000 });
  const ms = Math.round(performance.now() - t1);
  console.log(`status: sequenced (${ms} ms)  success=${receipt.success}  tx ${receipt.receipt.transactionHash}`);
  console.log(`actualGasUsed ${receipt.actualGasUsed} · actualGasCost ${formatUnits(receipt.actualGasCost, 18)} tQDAY`);
  if (net.id === 44005) console.log(`explorer: https://explorer-test.qday.info/tx/${receipt.receipt.transactionHash}`);
  const code = await publicClient.getCode({ address: account.address });
  console.log(`Kernel deployed: ${!!code && code !== "0x"} · payee tUSD8: ${formatUnits(await publicClient.readContract({ address: TUSD8, abi: erc20Abi, functionName: "balanceOf", args: [payee] }), 6)}`);
}

main().catch((e) => {
  console.error(`S1 failed: ${e instanceof Error ? e.message.split("\n").slice(0, 6).join("\n") : String(e)}`);
  process.exit(1);
});
