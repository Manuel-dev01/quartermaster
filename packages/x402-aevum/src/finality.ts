/**
 * Polygon CDK finality for a block: sequenced (trusted) → virtual (batch posted to L1) → verified (ZK-proven).
 * The receipts service owns the full tracker; this is the hook the facilitator calls lazily.
 */
import { hexToBigInt, type Hex, type PublicClient } from "viem";
import type { Finality } from "./ledger";

export type FinalityProvider = (blockNumber: bigint) => Promise<Finality | null>;

/** Uses `zkevm_batchNumberByBlockNumber`, `zkevm_virtualBatchNumber`, `zkevm_verifiedBatchNumber`. Null where unsupported (anvil). */
export function zkevmFinality(client: PublicClient): FinalityProvider {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rpc = (method: string, params: unknown[] = []) => client.request({ method, params } as any) as Promise<Hex>;
  return async (blockNumber) => {
    try {
      const [batch, virtual, verified] = await Promise.all([
        rpc("zkevm_batchNumberByBlockNumber", [`0x${blockNumber.toString(16)}`]),
        rpc("zkevm_virtualBatchNumber"),
        rpc("zkevm_verifiedBatchNumber"),
      ]);
      const b = hexToBigInt(batch);
      if (hexToBigInt(verified) >= b) return "verified";
      if (hexToBigInt(virtual) >= b) return "virtual";
      return "sequenced";
    } catch {
      return null;
    }
  };
}
