import { defineConfig } from "vitest/config";

// Fork tests read remote Aevum state through anvil on first touch (~1 s per round trip), so allow time.
export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 240_000,
    // fork tests share one anvil; run files one at a time so nonces and balances don't interleave
    fileParallelism: false,
  },
});
