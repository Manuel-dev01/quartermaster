/**
 * Who pulls the breaker once a runaway agent racks up denials. Pluggable:
 *   guardian  the runner itself sends BreakerRegistry.quarantineAgent from qm-guardian (SDK breakerCalls)
 *   observe   something else does it (the watchtower service, services/watchtower): the runner only waits until
 *             the agent is quarantined on chain and finds the AgentQuarantined event for the evidence.
 * Anything implementing `BreakerTripper` can be passed in instead.
 */
import { parseAbiItem, type Address, type Hex } from "viem";
import { breakerCalls, breakerRegistryAbi } from "@quartermaster/sdk";
import { MAX_LOG_RANGE } from "@quartermaster/x402-aevum";
import type { Target } from "./env";
import { sendOk, type TxSender } from "./tx";
import type { TxRecord } from "./types";

export interface Denial {
  at: string;
  reason: string;
}

export interface TripRequest {
  realm: Address;
  agent: Address;
  reason: string;
  denials: Denial[];
}

export interface BreakerTripper {
  name: string;
  quarantine(t: Target, r: TripRequest): Promise<TxRecord>;
}

export function guardianTripper(sender: TxSender): BreakerTripper {
  return {
    name: `guardian (${sender.label})`,
    async quarantine(t, r) {
      const call = breakerCalls.quarantineAgent(t.ctx, r.realm, r.agent, r.reason);
      return sendOk(t.client, sender, "guardian quarantines the runaway agent (BreakerRegistry.quarantineAgent)", call);
    },
  };
}

const quarantinedEvent = parseAbiItem("event AgentQuarantined(address indexed realm, address indexed agent, address indexed by, string reason)");

export function observeTripper(o: { timeoutMs?: number; pollMs?: number; onWaiting?: (r: TripRequest) => void } = {}): BreakerTripper {
  return {
    name: "observe (external watchtower)",
    async quarantine(t, r) {
      const from = await t.client.getBlockNumber({ cacheTime: 0 });
      o.onWaiting?.(r);
      const deadline = Date.now() + (o.timeoutMs ?? 120_000);
      for (;;) {
        const q = await t.client.readContract({ address: t.ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isQuarantined", args: [r.realm, r.agent] });
        if (q) break;
        if (Date.now() > deadline) throw new Error(`Nobody quarantined ${r.agent} within ${(o.timeoutMs ?? 120_000) / 1000} s (is the watchtower running?).`);
        await new Promise((res) => setTimeout(res, o.pollMs ?? 2_000));
      }
      const latest = await t.client.getBlockNumber({ cacheTime: 0 });
      let start = from > 50n ? from - 50n : 0n;
      for (; start <= latest; start += MAX_LOG_RANGE) {
        const end = start + MAX_LOG_RANGE - 1n > latest ? latest : start + MAX_LOG_RANGE - 1n;
        const logs = await t.client.getLogs({ address: t.ctx.breakerRegistry, event: quarantinedEvent, args: { realm: r.realm, agent: r.agent }, fromBlock: start, toBlock: end });
        const l = logs[logs.length - 1];
        if (l?.transactionHash) {
          const rc = await t.client.getTransactionReceipt({ hash: l.transactionHash as Hex });
          return { label: `quarantined by ${l.args.by} (observed): ${l.args.reason}`, hash: rc.transactionHash, status: rc.status, gasUsed: rc.gasUsed.toString(), block: rc.blockNumber.toString(), from: rc.from };
        }
      }
      throw new Error(`${r.agent} is quarantined, but the AgentQuarantined event wasn't found near block ${from}.`);
    },
  };
}
