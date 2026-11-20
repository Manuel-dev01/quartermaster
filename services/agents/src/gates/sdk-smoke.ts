/**
 * SDK smoke test on a local fork (chain 440050 only): grant → redelegate → budget → pay → revoke → budget says blocked.
 * Run with the facilitator and vendors pointed at the fork (see the G2 rehearsal). Refuses to run against Aevum.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestClient, getAddress, http } from "viem";
import { castSigner, createContext, describeDelegation, getBudget, grantRoot, payX402, redelegate, revokeCall } from "@quartermaster/sdk";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const RPC = process.env.QM_RPC_URL ?? "http://127.0.0.1:8563";
const VENDORS = process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4101";
const ctx = await createContext({ rpcUrl: RPC, deployments: JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8")) });
if (ctx.chainId !== 440050) throw new Error("sdk-smoke only runs on the local fork (440050).");
const treasury = getAddress(JSON.parse(readFileSync(resolve(REPO, "docs/evidence/g1-44005-a.json"), "utf8")).treasury);
const cfo = castSigner("qm-cfo", REPO);
const growth = castSigner("qm-agent-growth", REPO);
const research = castSigner("qm-agent-research", REPO);
const now = BigInt(Math.floor(Date.now() / 1000));

const root = await grantRoot(ctx, { treasury, owner: cfo, delegate: growth.address, cap: 40_000n, expiresAt: now + 86_400n, period: { amount: 30_000n, periodSeconds: 86_400n } });
const mid = await redelegate(ctx, { parent: root, signer: growth, delegate: research.address, cap: 20_000n, expiresAt: now + 3_600n, realm: treasury });
const chain = [mid, root];
console.log("root:", describeDelegation(ctx, root).join(" "));
console.log("mid: ", describeDelegation(ctx, mid).join(" "));
const b0 = await getBudget(ctx, chain);
console.log("budget before:", b0.remaining, b0.spendable);

const r = await payX402(ctx, `${VENDORS}/webresearch/brief?topic=sdk`, { chain, signer: research, realm: treasury, maxAmount: 10_000n });
console.log("pay:", r.ok ? { tx: r.tx, amount: r.amount, agentId: r.agentId } : r);
const b1 = await getBudget(ctx, chain);
console.log("budget after:", b1.remaining, b1.links.map((l) => [l.spent, l.remaining]));

const shady = await payX402(ctx, `${VENDORS}/shadydata/data`, { chain, signer: research, realm: treasury });
console.log("shady:", shady.ok ? "PAID (bad)" : `${shady.stage}: ${shady.reason}`);
const tooBig = await payX402(ctx, `${VENDORS}/translator/translate?text=hi`, { chain, signer: research, realm: treasury, maxAmount: 10_000n });
console.log("over limit:", tooBig.ok ? "PAID (bad)" : `${tooBig.stage}: ${tooBig.reason}`);

// growth revokes its own link to research (an EOA delegator: a plain tx; impersonated on the fork)
const tc = createTestClient({ mode: "anvil", transport: http(RPC) });
await tc.setBalance({ address: growth.address, value: 10n ** 18n });
await tc.impersonateAccount({ address: growth.address });
const call = revokeCall(ctx, mid);
const hash = await tc.request({ method: "eth_sendTransaction", params: [{ from: growth.address, to: call.to, data: call.data }] } as never);
await ctx.client.waitForTransactionReceipt({ hash: hash as `0x${string}` });
const b2 = await getBudget(ctx, chain);
console.log("after revoke:", b2.spendable, b2.blockedBy);
const after = await payX402(ctx, `${VENDORS}/marketdata/report`, { chain, signer: research, realm: treasury });
console.log("pay after revoke:", after.ok ? "PAID (bad)" : `${after.stage}: ${after.reason}`);
const pass = r.ok && b1.remaining === 20_000n - r.amount && !shady.ok && !tooBig.ok && !b2.spendable && !after.ok;
console.log(pass ? "SDK SMOKE PASS" : "SDK SMOKE FAIL");
process.exit(pass ? 0 : 1);
