/**
 * Helpers for tests against a local Aevum fork:
 *   anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8562
 * Only anvil's public test keys are used; every cheat call refuses to run unless the chain id is 440050.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, concat, createPublicClient, createTestClient, createWalletClient, defineChain, encodeAbiParameters, encodeFunctionData, http, parseAbi, type Address, type Hex, type PublicClient, keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";
import {
  KERNEL_ECDSA_VALIDATOR,
  KERNEL_V31_FACTORY,
  TUSD8,
  kernelAbi,
  kernelFactoryAbi,
  parseDeployment,
  type Deployment,
} from "../../src";

export const FORK_RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8562";
export const FORK_CHAIN_ID = 440050;
const MASTER_MINTER: Address = "0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1";

export const forkChain = defineChain({
  id: FORK_CHAIN_ID,
  name: "Aevum fork (test)",
  nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [FORK_RPC] } },
});

/** Test keys derived from a label at runtime (no key material in source); local fork only. */
export const KEYS = {
  deployer: keccak256(toHex("quartermaster-test:deployer")),
  cfo: keccak256(toHex("quartermaster-test:cfo")),
  growth: keccak256(toHex("quartermaster-test:growth")),
  research: keccak256(toHex("quartermaster-test:research")),
  payer: keccak256(toHex("quartermaster-test:payer")),
  merchant: keccak256(toHex("quartermaster-test:merchant")),
  webresearch: keccak256(toHex("quartermaster-test:webresearch")),
  shady: keccak256(toHex("quartermaster-test:shady")),
  relayer: keccak256(toHex("quartermaster-test:relayer")),
} satisfies Record<string, Hex>;
export const acct = (k: keyof typeof KEYS) => privateKeyToAccount(KEYS[k]);

export const publicClient = createPublicClient({ chain: forkChain, transport: http(FORK_RPC, { retryCount: 0 }) }) as PublicClient;
export const testClient = createTestClient({ mode: "anvil", chain: forkChain, transport: http(FORK_RPC) });
const wallet = createWalletClient({ chain: forkChain, transport: http(FORK_RPC) });

export async function forkAvailable(): Promise<boolean> {
  try {
    if ((await publicClient.getChainId()) !== FORK_CHAIN_ID) return false;
    // The derived test keys start unfunded (unlike anvil's defaults): give each gas money on the fork.
    for (const k of Object.keys(KEYS) as (keyof typeof KEYS)[]) {
      await testClient.setBalance({ address: acct(k).address, value: 10n ** 20n });
    }
    return true;
  } catch {
    return false;
  }
}

async function assertFork() {
  if ((await publicClient.getChainId()) !== FORK_CHAIN_ID) throw new Error(`Refusing: ${FORK_RPC} is not the local fork (chain ${FORK_CHAIN_ID}).`);
}

export function deployment(): Deployment {
  const here = fileURLToPath(new URL(".", import.meta.url));
  return parseDeployment(JSON.parse(readFileSync(resolve(here, "../../../../deployments/44005.json"), "utf8")));
}

/** Send a legacy tx from an impersonated address and wait for it. */
export async function sendAs(from: Address, to: Address, data: Hex, value = 0n) {
  await assertFork();
  await testClient.impersonateAccount({ address: from });
  await testClient.setBalance({ address: from, value: 10n ** 20n });
  const hash = await wallet.sendTransaction({ account: from, to, data, value, type: "legacy", gasPrice: await publicClient.getGasPrice(), gas: 3_000_000n });
  await testClient.stopImpersonatingAccount({ address: from });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`tx ${hash} reverted`);
  return r;
}

/** Give `to` tUSD8 (atomic units) via the master minter, and gas. Fork only. */
export async function deal(to: Address, atomic: bigint) {
  await assertFork();
  await testClient.setBalance({ address: to, value: 10n ** 19n });
  const abi = parseAbi(["function configureMinter(address,uint256) returns (bool)", "function mint(address,uint256) returns (bool)"]);
  await sendAs(MASTER_MINTER, TUSD8.address, encodeFunctionData({ abi, functionName: "configureMinter", args: [MASTER_MINTER, 10n ** 15n] }));
  await sendAs(MASTER_MINTER, TUSD8.address, encodeFunctionData({ abi, functionName: "mint", args: [to, atomic] }));
}

export async function tusd8Balance(who: Address): Promise<bigint> {
  return publicClient.readContract({
    address: TUSD8.address,
    abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
    functionName: "balanceOf",
    args: [who],
  });
}

/** A Kernel v3.1 account from the live factory, root ECDSA validator owned by `owner`. */
export async function createKernel(owner: Address): Promise<Address> {
  await assertFork();
  const data = encodeFunctionData({
    abi: kernelAbi,
    functionName: "initialize",
    args: [concat(["0x01", KERNEL_ECDSA_VALIDATOR]), "0x0000000000000000000000000000000000000000", owner, "0x", []],
  });
  const salt = bytesToHex(randomBytes(32));
  const addr = await publicClient.readContract({ address: KERNEL_V31_FACTORY, abi: kernelFactoryAbi, functionName: "getAddress", args: [data, salt] });
  const deployer = acct("deployer");
  const hash = await wallet.sendTransaction({
    account: deployer,
    to: KERNEL_V31_FACTORY,
    data: encodeFunctionData({ abi: kernelFactoryAbi, functionName: "createAccount", args: [data, salt] }),
    type: "legacy",
    gasPrice: await publicClient.getGasPrice(),
    gas: 1_000_000n,
  });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("Kernel creation reverted");
  return addr;
}

/** Install the DelegationManager as a Kernel executor (self-call via impersonation, instead of a UserOp). */
export async function installExecutor(kernel: Address, dm: Address) {
  const initData = concat(["0x0000000000000000000000000000000000000000", encodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], ["0x", "0x"])]);
  await sendAs(kernel, kernel, encodeFunctionData({ abi: kernelAbi, functionName: "installModule", args: [2n, dm, initData] }));
  const ok = await publicClient.readContract({ address: kernel, abi: kernelAbi, functionName: "isModuleInstalled", args: [2n, dm, "0x"] });
  if (!ok) throw new Error("executor not installed");
}

export async function relayerNonce(addr: Address, tag: "latest" | "pending" = "pending") {
  return publicClient.getTransactionCount({ address: addr, blockTag: tag });
}

export async function blockTime(): Promise<number> {
  return Number((await publicClient.getBlock()).timestamp);
}
