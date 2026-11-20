/**
 * CFO approvals CLI.
 *
 *   pnpm --filter @quartermaster/agents approvals list [--all]
 *   pnpm --filter @quartermaster/agents approvals show <id>
 *   pnpm --filter @quartermaster/agents approvals approve <id>      # signs with qm-cfo inside `cast`
 *   pnpm --filter @quartermaster/agents approvals reject <id> <reason…>
 *
 * Env: QM_RPC_URL (the chain the requests are for), QM_APPROVALS_DB (default services/agents/data/approvals-<chain>.sqlite).
 * Approving signs off-chain only (a delegation or an EIP-3009 authorization); it never broadcasts.
 */
import { approveRequest, describeGrant, describeRequest } from "./approve.js";
import { approvalsDbPath } from "./path.js";
import { ApprovalStore } from "./store.js";
import { loadOrg } from "../runtime/org.js";

async function main() {
  const [cmd = "list", id, ...rest] = process.argv.slice(2);
  const org = await loadOrg();
  const store = new ApprovalStore(approvalsDbPath(org.ctx.chainId));
  try {
    if (cmd === "list") {
      const rows = store.list(rest.includes("--all") || id === "--all" ? undefined : "pending");
      if (!rows.length) console.log(id === "--all" ? "No approval requests." : "Nothing waiting for you.");
      for (const r of rows) console.log(describeRequest(r).join("\n") + "\n");
      return;
    }
    if (!id) throw new Error(`usage: approvals ${cmd} <id>`);
    if (cmd === "show") {
      const r = store.get(id);
      if (!r) throw new Error(`No approval request ${id}.`);
      console.log([...describeRequest(r), ...describeGrant(org.ctx, r).map((l) => `  ${l}`)].join("\n"));
      return;
    }
    if (cmd === "approve") {
      const r = await approveRequest(store, id, { ctx: org.ctx, treasury: org.treasury, cfo: org.signer("cfo"), payeePolicy: org.policy.payee, by: "qm-cfo (CLI)" });
      console.log(`Approved ${id}. You signed:\n${describeGrant(org.ctx, r).map((l) => `  ${l}`).join("\n")}`);
      return;
    }
    if (cmd === "reject") {
      store.reject(id, "qm-cfo (CLI)", rest.join(" ") || "rejected by the CFO");
      console.log(`Rejected ${id}.`);
      return;
    }
    throw new Error(`Unknown command ${cmd}. Use list, show, approve or reject.`);
  } finally {
    store.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
