#!/usr/bin/env node
// Summarise a forge broadcast log as a markdown table (step, gas used, status, explorer link).
// Usage: node report.mjs [chainId=44005]
import { readFileSync } from "node:fs";

const chainId = process.argv[2] ?? "44005";
const path = `broadcast/S5Aevum.s.sol/${chainId}/run-latest.json`;
const run = JSON.parse(readFileSync(path, "utf8"));
const explorer = chainId === "44005" ? "https://explorer-test.qday.info/tx/" : null;

const handleOps = ["installModule(executor) UserOp", "disableDelegation(root) UserOp"];
let hOps = 0;
const label = (t) => {
  if (t.transactionType === "CREATE") return `deploy ${t.contractName}`;
  const fn = (t.function ?? "").split("(")[0];
  if (fn === "handleOps") return handleOps[hOps++] ?? "handleOps";
  if (fn === "createAccount") return "Kernel v3.1 createAccount (factory)";
  if (fn === "redeemDelegations") return "redeemDelegations (3-link chain)";
  if (fn === "run") return `KeccakLoop.run(${BigInt(t.arguments?.[0] ?? 0)})`;
  if (fn === "verifyAndSeal") return "WOTS+ verifyAndSeal";
  if (fn === "transfer") return "tUSD8 transfer to treasury";
  if (!fn) return "tQDAY to treasury (UserOp gas)";
  return fn;
};

const receipts = new Map(run.receipts.map((r) => [r.transactionHash, r]));
console.log("| # | Step | Gas used | Status | Tx |");
console.log("|---|---|---:|---|---|");
run.transactions.forEach((t, i) => {
  const r = receipts.get(t.hash);
  const gas = r ? BigInt(r.gasUsed).toLocaleString("en-US") : "—";
  const status = !r ? "not mined" : r.status === "0x1" ? "ok" : "REVERTED";
  const link = explorer && t.hash ? `[${t.hash.slice(0, 10)}…](${explorer}${t.hash})` : (t.hash ?? "—");
  console.log(`| ${i + 1} | ${label(t)} | ${gas} | ${status} | ${link} |`);
});
