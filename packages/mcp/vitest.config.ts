import { defineConfig } from "vitest/config";

// Fork tests read remote Aevum state through anvil on first touch and wait for settlement, so allow time.
export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
