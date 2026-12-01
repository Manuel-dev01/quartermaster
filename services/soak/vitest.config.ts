import { defineConfig } from "vitest/config";

// The fork run makes 50+ real payments through the fork stack (anvil reads remote Aevum state on first touch).
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 240_000,
    fileParallelism: false,
  },
});
