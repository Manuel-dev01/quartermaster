/** Bugs found by running this suite against the stack. Carried into every evidence file. */
import type { Finding } from "./types";

export const FINDINGS: Finding[] = [
  {
    id: "F1-header-size",
    title: "4-link x402 payments failed at the vendor: PAYMENT-SIGNATURE exceeded Node's 16 KB header limit",
    foundBy: "04-runaway-loop",
    detail:
      "The erc7710 PAYMENT-SIGNATURE header grows about 2.9 KB per delegation link: 14,128 bytes for 3 links, 17,028 for 4, 19,928 for 5. " +
      "Node's default max header size is 16 KB, so the vendors server reset the connection on any chain of 4+ links (buyer saw `fetch failed`). " +
      "Case 04 keeps a 4-link chain (treasury → Growth → Research → runaway agent → leaf) so it proves the fix.",
    status: "Found by the red team, fixed in bfc37ea (vendors serve with maxHeaderSize 64 KB).",
  },
  {
    id: "F2-period-start",
    title: "Period-limited grants can be refused as 'over the per-period limit' before they have even started",
    foundBy: "04-runaway-loop",
    detail:
      "SDK redelegate()/grantRoot() default the ERC20PeriodTransferEnforcer start date to wall clock − 60 s. When the chain head lags the wall clock " +
      "by more than that (a fresh fork; any quiet period on a chain that only makes blocks for txs), the facilitator's eth_call at `latest` reverts " +
      "`ERC20PeriodTransferEnforcer:transfer-not-started`, and errors.ts translates every ERC20PeriodTransferEnforcer revert as \"This payment would exceed " +
      "a per-period spending limit\", which is wrong for this one. Repro: fork-stack up, wait 2+ min without txs, redelegate with `period` and pay.",
    status:
      "Open (not our package). Suggested: default the start to the chain head's timestamp (or now − 1 h), and map transfer-not-started to " +
      "\"This budget's spending period hasn't started yet.\" The suite now passes an explicit start.",
  },
];
