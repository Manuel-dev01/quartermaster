/**
 * Phase 6, item 3: ERC-8004 `giveFeedback` with proof of payment. The client is the Kernel treasury, the payer of
 * the item-1 eip3009 payment to MarketData (agent 1), so the feedback comes from the account that actually paid. It is
 * a CFO-signed treasury UserOp relayed by qm-ops (giveFeedback is open to any client that isn't the agent's
 * owner/operator; the registry's admin is irrelevant here).
 *
 * feedbackURI is a data: URI holding an ERC-8004 feedback file whose `proofOfPayment` names the settlement tx, plus
 * the receipts service's EIP-712 receipt for it (id + signature, read from the gateway's public /api/receipts).
 * feedbackHash = keccak256 of that JSON, as the spec defines it.
 *
 * Usage: tsx scripts/phase6/feedback.ts
 */
import { encodeFunctionData, getAddress, keccak256, parseAbi, parseEventLogs, toHex, type Hex } from "viem";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { castKey, context, done, EXPLORER_TX, kernelUserOp, recordTx, relayUserOp, REPO, type EvidenceRow } from "./lib";

const BACKEND = "https://backend-production-0fb17e65.up.railway.app";
const TREASURY = getAddress("0xC19314F353a846E5E3332c69B596CC7731295A68");
const reputationAbi = parseAbi([
  "function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
  "function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)",
  "event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)",
]);

interface Receipt {
  id: Hex;
  tx: Hex;
  payer: string;
  payee: string;
  amount: string;
  signature: Hex;
  createdAt: string;
  block: string;
}

async function findReceipt(tx: Hex): Promise<Receipt | undefined> {
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const url = `${BACKEND}/api/receipts?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const j = (await (await fetch(url)).json()) as { items: Receipt[]; cursor: string | null };
    const hit = j.items.find((r) => r.tx.toLowerCase() === tx.toLowerCase());
    if (hit) return hit;
    if (!j.cursor) return undefined;
    cursor = j.cursor;
  }
  return undefined;
}

async function main() {
  const ctx = await context();
  const item = "erc8004-feedback";
  const prev = done(ctx.chainId, item);
  if (prev) return console.log(`${item} already done: ${prev.tx}`);
  // the live payment this feedback is about (item 1b), read from the Aevum results even when rehearsing on a fork
  const liveRows = (JSON.parse(readFileSync(join(REPO, "docs", "evidence", "phase6-44005.json"), "utf8")) as { rows: EvidenceRow[] }).rows;
  const payment = liveRows.find((r) => r.item === "eip3009-kernel" && r.status === "success");
  if (!payment) throw new Error("Run eip3009.ts kernel first: the feedback needs a settled payment from the treasury.");
  const p = payment.extra as { payTo: string; amount: string; resource: string; payer: string };
  if (getAddress(p.payer) !== TREASURY) throw new Error("The recorded payment isn't from the treasury.");

  // payee → ERC-8004 agent, from the registry (never typed in)
  const agentId = 1n;
  const wallet = await ctx.client.readContract({
    address: ctx.identityRegistry,
    abi: parseAbi(["function getAgentWallet(uint256 agentId) view returns (address)"]),
    functionName: "getAgentWallet",
    args: [agentId],
  });
  if (getAddress(wallet) !== getAddress(p.payTo)) throw new Error(`Agent ${agentId}'s wallet ${wallet} isn't the payment's payee ${p.payTo}.`);

  const receipt = await findReceipt(payment.tx);
  if (!receipt) throw new Error(`No signed receipt for ${payment.tx} on the gateway yet.`);
  console.log(`receipt ${receipt.id} for ${payment.tx}`);

  const reputation = getAddress(String((JSON.parse(readFileSync(join(REPO, "deployments", "44005.json"), "utf8")) as Record<string, unknown>).ERC8004ReputationRegistry));
  const feedback = {
    agentRegistry: `eip155:44005:${ctx.identityRegistry}`,
    agentId: Number(agentId),
    clientAddress: `eip155:44005:${TREASURY}`,
    createdAt: new Date().toISOString(),
    value: 90,
    valueDecimals: 0,
    tag1: "quality",
    tag2: "x402-eip3009",
    endpoint: p.resource,
    proofOfPayment: { fromAddress: TREASURY, toAddress: getAddress(p.payTo), chainId: "44005", txHash: payment.tx },
    receipt: { id: receipt.id, signature: receipt.signature, block: receipt.block, amount: receipt.amount, explorer: `${EXPLORER_TX}${payment.tx}` },
  };
  const json = JSON.stringify(feedback);
  const feedbackURI = `data:application/json;base64,${Buffer.from(json, "utf8").toString("base64")}`;
  const feedbackHash = keccak256(toHex(json));
  const call = {
    target: reputation,
    value: 0n,
    callData: encodeFunctionData({
      abi: reputationAbi,
      functionName: "giveFeedback",
      args: [agentId, 90n, 0, feedback.tag1, feedback.tag2, feedback.endpoint, feedbackURI, feedbackHash],
    }),
  };
  console.log(`feedbackURI ${feedbackURI.length} chars, feedbackHash ${feedbackHash}`);
  const cfo = castKey("qm-cfo", ctx.chainId);
  const ops = castKey("qm-ops", ctx.chainId);
  const op = await kernelUserOp(ctx, TREASURY, [call], { call: 450_000n });
  const { sent, userOpHash } = await relayUserOp(ctx, op, cfo, ops, [call]);
  const ev = parseEventLogs({ abi: reputationAbi, eventName: "NewFeedback", logs: sent.receipt.logs })[0];
  if (!ev) throw new Error(`No NewFeedback event in ${sent.hash}.`);
  await recordTx(ctx, item, sent.hash, "ERC-8004 giveFeedback from the paying treasury (UserOp) with a feedbackURI carrying proofOfPayment (settlement tx) and the EIP-712 receipt; feedbackHash = keccak256(file)", {
    agentId: agentId.toString(),
    client: TREASURY,
    feedbackIndex: ev.args.feedbackIndex.toString(),
    paymentTx: payment.tx,
    receiptId: receipt.id,
    feedbackHash,
    feedbackFile: feedback,
    userOpHash,
  });
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
