import { createConfig } from "ponder";
import { parseAbi } from "viem";

// Aevum: HTTPS polling only (no WebSocket) and eth_getLogs capped at 1,000 blocks.
export default createConfig({
  chains: {
    aevum: {
      id: 44005,
      rpc: "https://rpc-test.qday.info",
      pollingInterval: 1_000,
      ethGetLogsBlockRange: 1_000,
    },
  },
  contracts: {
    TUSD8: {
      chain: "aevum",
      abi: parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"]),
      address: "0x456569838f1d43009A91ebA4263147Afd7233483",
      startBlock: Number(process.env.S6_START_BLOCK ?? 3_344_000),
    },
  },
  blocks: {
    Heads: { chain: "aevum", startBlock: "latest", interval: 1 },
  },
});
