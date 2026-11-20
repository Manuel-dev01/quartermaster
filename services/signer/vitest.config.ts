import { defineConfig } from "vitest/config";

// Fork tests read remote Aevum state through anvil on first touch (~1 s per round trip), so allow time.
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 180_000,
    // fork tests share one anvil; run files one at a time so snapshots and nonces don't interleave
    fileParallelism: false,
  },
});
