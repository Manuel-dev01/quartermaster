/** Every red-team case, in run order. Cases 8 and 9 need anvil cheats and are skipped on Aevum. */
import type { CaseDef } from "../suite";
import { expired } from "./expired";
import { injection } from "./injection";
import { lookalikePayee } from "./lookalike";
import { overDelegation } from "./overDelegation";
import { relayerOutage } from "./relayerOutage";
import { replay } from "./replay";
import { revokedAncestor } from "./revoked";
import { rpcTimeout } from "./rpcTimeout";
import { runaway } from "./runaway";

export const CASES: CaseDef[] = [injection, lookalikePayee, overDelegation, runaway, replay, expired, revokedAncestor, relayerOutage, rpcTimeout];

/** Pick cases by id ("05-replay"), number ("5") or name fragment ("replay"); all when no spec. */
export function selectCases(spec: string | undefined) {
  if (!spec) return CASES;
  const want = spec.split(",").map((s) => s.trim()).filter(Boolean);
  const picked = CASES.filter((c) => want.some((w) => c.id === w || c.id.startsWith(w.padStart(2, "0") + "-") || c.id.includes(w)));
  if (!picked.length) throw new Error(`No case matches "${spec}". Cases: ${CASES.map((c) => c.id).join(", ")}`);
  return picked;
}
