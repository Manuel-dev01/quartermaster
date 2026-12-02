import { describe, expect, it } from "vitest";
import { remoteSigner, SignerUnavailable } from "../src/client";

describe("remoteSigner error wording", () => {
  it("a slow signer is reported as slow, not unreachable", async () => {
    const slow: typeof fetch = (_u, init) =>
      new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason)));
    const p = remoteSigner("http://signer.test", "t".repeat(32), "soak-1", { fetch: slow, timeoutMs: 50 });
    await expect(p).rejects.toBeInstanceOf(SignerUnavailable);
    await expect(p).rejects.toThrow(/didn't answer within 0 s.*Nothing was paid/);
  });

  it("a refused connection is still reported as unreachable", async () => {
    const down: typeof fetch = () => Promise.reject(new TypeError("fetch failed"));
    await expect(remoteSigner("http://signer.test", "t".repeat(32), "soak-1", { fetch: down })).rejects.toThrow(/isn't reachable/);
  });
});
