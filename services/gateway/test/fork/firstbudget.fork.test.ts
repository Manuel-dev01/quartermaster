/// <reference lib="dom" />
/**
 * The setup wizard end to end on the fork, with a fresh owner key and the console's own code (apps/console/src/lib:
 * the validating gateway client, firstBudget.ts and the x402 rail /try uses), against this gateway over HTTP:
 *   1. plan + the owner's personal_sign over the userOpHash + submit: the visitor's Kernel v3.1 treasury is created
 *   2. first budget: the browser's agent key; the gateway drafts the root grant; the owner signs Kernel's EIP-712 wrapper
 *      (what eth_signTypedData_v4 signs); 0x00 ‖ sig is accepted by isValidSignature on the new Kernel; registered,
 *      and the tree shows it under the visitor's treasury
 *   3. fund: tUSD8 to the treasury (fork deal), seen by GET /api/setup/treasury/:kernel
 *   4. first payment: the agent key pays MarketData from the visitor's treasury (x402 erc7710, facilitator relayer gas)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { erc20Abi, getAddress, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getBudget } from "@quartermaster/sdk";
import { ERC1271_MAGIC, TUSD8, delegationDigest, delegationHash } from "@quartermaster/x402-aevum";
import { createGatewayClient } from "../../../../apps/console/src/lib/api";
import { payFirst, signFirstBudget, type FirstBudgetSaved } from "../../../../apps/console/src/lib/firstBudget";
import { parseDelegation } from "../../../../apps/console/src/lib/rails";
import { createTransport } from "../../../../apps/console/src/lib/transport";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { REPO } from "../helpers";
import { FORK_RPC, client, startForkStack, unavailable } from "./env";

const skip = await unavailable();
if (skip) console.warn(`[gateway first-budget fork] skipped: ${skip}`);

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

describe.skipIf(Boolean(skip))("setup wizard first budget on the fork (fresh owner, console code)", () => {
  let s: Awaited<ReturnType<typeof startForkStack>>;
  let gw: ReturnType<typeof createGatewayClient>;
  const owner = privateKeyToAccount(generatePrivateKey());
  let kernel: Address;
  let saved: FirstBudgetSaved;
  const policy = { delegateLabel: "Research", cap: "1500000", period: { amount: "50000", seconds: 86_400 }, expiresInSeconds: 2_592_000, maxPerPayment: null, payees: "erc8004-verified" as const, minReputation: 70 };

  beforeAll(async () => {
    s = await startForkStack();
    gw = createGatewayClient({ baseUrl: s.gateway });
  }, 240_000);
  afterAll(() => s?.stop());

  it("1. creates the visitor's Kernel treasury (owner personal_signs the UserOp hash, ops relays)", async () => {
    const plan = await gw.setupKernel({ owner: owner.address });
    kernel = getAddress(plan.kernel);
    const signature = await owner.signMessage({ message: { raw: plan.userOpHash as Hex } });
    const t0 = performance.now();
    const r = await gw.setupKernelSubmit({ userOp: plan.userOp, signature });
    console.log(`setup handleOps ${r.tx} ${r.status}, ${r.gasUsed} gas, ${Math.round(performance.now() - t0)} ms`);
    expect(r.status).toBe("sequenced");
    expect(await client.getCode({ address: kernel })).not.toBe("0x");
  });

  it("2. signs the first budget with Kernel's EIP-712 wrapper; the new Kernel accepts it (ERC-1271); it's in the tree", async () => {
    const stages: string[] = [];
    const t0 = performance.now();
    saved = await signFirstBudget({
      gateway: gw,
      kernel,
      owner: owner.address,
      policy,
      storage: mem(),
      // what eth_signTypedData_v4 does in the wallet
      signTypedData: (_o, td) => owner.signTypedData({ ...td, domain: { ...td.domain, verifyingContract: td.domain.verifyingContract as Address }, message: { hash: td.message.hash as Hex } }),
      onStage: (x) => stages.push(x),
    });
    console.log(`first budget signed and registered in ${Math.round(performance.now() - t0)} ms (${stages.join(" → ")})`);
    const root = parseDelegation(saved.delegation!);
    expect(root.delegator).toBe(kernel);
    expect(root.delegate).toBe(saved.agent);
    expect(saved.delegationHash).toBe(delegationHash(root));
    const magic = await client.readContract({ address: kernel, abi: parseAbi(["function isValidSignature(bytes32, bytes) view returns (bytes4)"]), functionName: "isValidSignature", args: [delegationDigest(root, s.ctx.chainId, s.ctx.dep.KernelDelegationManager), root.signature] });
    expect(magic).toBe(ERC1271_MAGIC);
    const node = (await gw.tree()).nodes.find((n) => n.id === saved.delegationHash);
    expect(node).toMatchObject({ kind: "root", treasury: kernel, delegateLabel: "Research (your agent)", status: "active", cap: "1500000", revokeBy: null });
  });

  it("3. the funding step sees tUSD8 arrive in the treasury", async () => {
    expect((await gw.setupTreasury(kernel)).balance).toBe("0");
    // async: the gateway is served from this process, so a blocking exec would stall it
    await promisify(execFile)("bash", ["scripts/fork-deal.sh", kernel, "1"], { cwd: REPO, env: { ...process.env, FORK_RPC } });
    const t = await gw.setupTreasury(kernel);
    expect(t.balance).toBe("1000000");
    expect(t.grants).toContain(saved.delegationHash);
  });

  it("4. the agent key pays MarketData from the visitor's own treasury (the /try rail)", async () => {
    const org = await gw.org();
    const v = (await gw.vendors()).find((x) => x.key === "marketdata" && x.verified)!;
    expect(v).toBeDefined();
    const t0 = performance.now();
    const stages: string[] = [];
    const paid = await payFirst({ org, saved, vendor: v, transport: createTransport("direct"), onStage: (st) => stages.push(st) });
    if (!paid.ok) throw new Error(`payment refused (${paid.layer}): ${paid.reason}`);
    const rec = await client.getTransactionReceipt({ hash: paid.tx });
    console.log(`first payment ${paid.tx} in ${Math.round(performance.now() - t0)} ms, ${rec.gasUsed} gas, from ${rec.from} (relayer ${s.relayer})`);
    expect(rec.status).toBe("success");
    const moved = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: rec.logs }).find((l) => getAddress(l.address) === getAddress(TUSD8.address));
    expect(moved?.args.from).toBe(kernel);
    expect(moved?.args.to).toBe(v.payTo);
    expect(moved?.args.value).toBe(BigInt(paid.amount));
    const b = await getBudget(s.ctx, [parseDelegation(saved.delegation!)]);
    expect(b.links[0]!.spent).toBe(BigInt(paid.amount));
    expect((await gw.setupTreasury(kernel)).balance).toBe((1_000_000n - BigInt(paid.amount)).toString());
  });
});
