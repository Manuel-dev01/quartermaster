import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { delegationHash, type Delegation } from "@quartermaster/x402-aevum";
import { ConfigError, parseConfig } from "../../src/config";
import { makeSigner, registerChain, type RegisteringSigner } from "../../src/signers";
import { fixture } from "./helpers";

const base = (signer: unknown, dir = tmpdir()) =>
  parseConfig({ rpcUrl: "http://127.0.0.1:1", deploymentsFile: "d.json", vendorsUrl: "http://v.test", chainFile: "c.json", signer }, dir);

describe("remote signer", () => {
  it("needs exactly one token source", () => {
    expect(() => base({ kind: "remote", url: "http://127.0.0.1:7410", agent: "research" })).toThrow(ConfigError);
    expect(() => base({ kind: "remote", url: "http://127.0.0.1:7410", agent: "research", tokenEnv: "A", tokenFile: "t" })).toThrow(/exactly one of tokenEnv or tokenFile/);
  });

  it("calls remoteSigner(url, token, agent) with the token from a file, and registers the chain root first", async () => {
    const f = await fixture();
    const dir = mkdtempSync(join(tmpdir(), "qm-mcp-sig-"));
    writeFileSync(join(dir, "signer.token"), "tok-0123456789abcdef0123456789\n");
    const cfg = base({ kind: "remote", url: "http://127.0.0.1:7410", agent: "research", tokenFile: "signer.token" }, dir);
    const calls: unknown[][] = [];
    const registered: string[] = [];
    const fake: RegisteringSigner = {
      address: f.research.address,
      signTypedData: f.research.signTypedData,
      registerDelegation: async (d: Delegation) => {
        registered.push(delegationHash(d));
        return delegationHash(d);
      },
    };
    const s = await makeSigner(cfg, async (spec) => {
      expect(spec).toBe("@quartermaster/signer/client");
      return { remoteSigner: async (...a: unknown[]) => (calls.push(a), fake) };
    });
    expect(calls).toEqual([["http://127.0.0.1:7410", "tok-0123456789abcdef0123456789", "research"]]);
    expect(await registerChain(s, f.chain)).toBe(2);
    expect(registered).toEqual([delegationHash(f.chain[1]!), delegationHash(f.chain[0]!)]);
  });

  it("explains a missing token env var and a refused registration in plain language", async () => {
    const cfg = base({ kind: "remote", url: "http://127.0.0.1:7410", agent: "research", tokenEnv: "QM_TEST_NO_SUCH_TOKEN" });
    await expect(makeSigner(cfg, async () => ({ remoteSigner: async () => ({}) }))).rejects.toThrow(/QM_TEST_NO_SUCH_TOKEN isn't set/);
    const f = await fixture();
    const refusing: RegisteringSigner = {
      address: f.research.address,
      signTypedData: f.research.signTypedData,
      registerDelegation: async () => {
        throw new Error("The signer refused: bad signature");
      },
    };
    await expect(registerChain(refusing, f.chain)).rejects.toThrow(/wouldn't accept link 2 of the chain: The signer refused/);
  });

  it("the services/signer client resolves from this package", async () => {
    const mod = (await import("@quartermaster/signer/client")) as Record<string, unknown>;
    expect(typeof mod.remoteSigner).toBe("function");
  });
});
