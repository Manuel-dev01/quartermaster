import { defineConfig } from "vitest/config";

// Fork tests talk to one anvil and sign with `cast` (slow, serial): allow time, one file at a time.
export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
