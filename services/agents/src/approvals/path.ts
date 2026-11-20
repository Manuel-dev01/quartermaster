import { resolve } from "node:path";
import { REPO } from "../runtime/org.js";

/** One queue per chain, git-ignored (*.sqlite). */
export function approvalsDbPath(chainId: number, env: NodeJS.ProcessEnv = process.env): string {
  return env.QM_APPROVALS_DB ?? resolve(REPO, `services/agents/data/approvals-${chainId}.sqlite`);
}
