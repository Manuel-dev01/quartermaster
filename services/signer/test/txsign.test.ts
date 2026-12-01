/**
 * POST /sign-tx: operational keys (guardian, ops relayer) sign only the transactions their policy names. Every
 * refusal has a code and a plain reason, is audited and reported to the watchtower; raw-hash signing stays with
 * Kernel owners.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { encodeFunctionData, getAddress, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, toHex, type Address, type Hex } from "viem";
import { createSignerApp, type DenialEvent } from "../src";
import { SignerRefusal, remoteSigner, type RemoteSigner } from "../src/client";
import { readPolicies } from "../src/config";
import { ENTRY_POINT_V07, checkTx, parseTxPolicy, selectorOf } from "../src/txpolicy";
import { SignerStore } from "../src/store";
import { Vault } from "../src/vault";
import { CHAIN_ID, DEPLOYMENTS, env, okBudget } from "./fixtures";
import { delegationManagerAbi } from "@quartermaster/x402-aevum";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");

const dir = mkdtempSync(join(tmpdir(), "qm-signer-tx-"));
const TOKEN = "test-token-tx-all-keys-0123456789";
const GUARDIAN_ONLY = "test-token-tx-guardian-0123456789";
const reports: DenialEvent[] = [];
const BREAKER = getAddress(DEPLOYMENTS.BreakerRegistry as string);
const ESCROW = getAddress(DEPLOYMENTS.EngagementEscrow as string);
const REALM: Address = "0x00000000000000000000000000000000000c0ffe";
const breakerAbi = parseAbi([
  "function quarantineAgent(address realm, address agent, string reason)",
  "function tripDelegation(address realm, bytes32 delegationHash, string reason)",
  "function setGuardian(address guardian, bool enabled)",
]);
const quarantine = encodeFunctionData({ abi: breakerAbi, functionName: "quarantineAgent", args: [REALM, "0x00000000000000000000000000000000000000a1", "test"] });
const handleOpsData = encodeFunctionData({
  abi: parseAbi(["function handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[] ops, address beneficiary)"]),
  functionName: "handleOps",
  args: [[], "0x00000000000000000000000000000000000000b1"],
});
const releaseData = encodeFunctionData({ abi: parseAbi(["function release(bytes32 id)"]), functionName: "release", args: [keccak256(toHex("e"))] });

let url = "";
let server: ReturnType<typeof serve>;
let vault: Vault;
let guardian: RemoteSigner, ops: RemoteSigner, cfo: RemoteSigner, tight: RemoteSigner;
const base = (to: Address, data: Hex) => ({ type: "legacy" as const, chainId: CHAIN_ID, nonce: 7, gasPrice: 1_000_000_000n, gas: 100_000n, to, value: 0n, data });
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof SignerRefusal) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};

beforeAll(async () => {
  vault = await Vault.open(dir, Buffer.from("pw"), { scryptN: 2 ** 10 });
  vault.generate("guardian");
  vault.generate("ops");
  vault.generate("tight");
  vault.generate("cfo", { kernelOwner: true });
  const app = createSignerApp({
    vault,
    store: new SignerStore(),
    env,
    policies: {
      guardian: { tx: parseTxPolicy("guardian", DEPLOYMENTS), burst: 50, ratePerMinute: 600 },
      ops: { tx: parseTxPolicy("ops", DEPLOYMENTS), burst: 50, ratePerMinute: 600 },
      tight: { tx: parseTxPolicy("guardian", DEPLOYMENTS), burst: 2, ratePerMinute: 1 },
    },
    budgetOf: async () => okBudget(),
    verifyDelegation: async () => true,
    tokens: [
      { token: TOKEN, agents: "*" },
      { token: GUARDIAN_ONLY, agents: ["guardian"] },
    ],
    report: (e) => reports.push(e),
  });
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((r) => server.once("listening", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  [guardian, ops, cfo, tight] = (await Promise.all(["guardian", "ops", "cfo", "tight"].map((n) => remoteSigner(url, TOKEN, n)))) as RemoteSigner[] as [RemoteSigner, RemoteSigner, RemoteSigner, RemoteSigner];
});
afterAll(() => {
  server?.close();
  vault?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("tx policies", () => {
  it("presets resolve to the deployed contracts and known selectors", () => {
    const g = parseTxPolicy("guardian", DEPLOYMENTS);
    expect(g.allow).toHaveLength(1);
    expect(g.allow[0]!.to).toBe(BREAKER);
    expect(g.allow[0]!.selectors).toEqual([selectorOf("tripDelegation"), selectorOf("quarantineAgent"), selectorOf("tripRealm")]);
    expect(g.maxValue).toBe(0n);
    const o = parseTxPolicy("ops", DEPLOYMENTS);
    expect(o.allow.map((a) => a.to)).toEqual([ENTRY_POINT_V07, ESCROW]);
    expect(o.allow[0]!.selectors).toEqual(["0x765e827f"]); // EntryPoint v0.7 handleOps
    expect(o.allow[1]!.selectors).toHaveLength(3);
    expect(() => parseTxPolicy({ allow: [{ to: "Nope", selectors: ["release"] }] }, DEPLOYMENTS)).toThrow(/no Nope/);
    expect(() => parseTxPolicy({ allow: [{ to: BREAKER, selectors: ["unknownFn"] }] }, DEPLOYMENTS)).toThrow(/Unknown function/);
  });

  it("QM_SIGNER_TX_KEYS and the policies file combine (the file wins per field)", () => {
    const deps = join(dir, "deployments.json");
    const file = join(dir, "policies.json");
    writeFileSync(deps, JSON.stringify(DEPLOYMENTS));
    writeFileSync(file, JSON.stringify({ ops: { burst: 3, tx: { allow: [{ to: "EntryPoint", selectors: ["handleOps"] }], maxGas: "1500000" } } }));
    const p = readPolicies({ QM_SIGNER_TX_KEYS: "guardian:guardian, ops:ops", QM_SIGNER_POLICIES_FILE: file }, deps);
    expect(p.guardian?.tx?.allow[0]!.to).toBe(BREAKER);
    expect(p.ops?.burst).toBe(3);
    expect(p.ops?.tx?.allow).toHaveLength(1);
    expect(p.ops?.tx?.maxGas).toBe(1_500_000n);
    expect(() => readPolicies({ QM_SIGNER_TX_KEYS: "guardian" }, deps)).toThrow(/agent:preset/);
    expect(() => readPolicies({ QM_SIGNER_TX_KEYS: "guardian:root" }, deps)).toThrow();
  });

  it("the sandbox issuer may only revoke (disableDelegation on the DelegationManager), from the shipped policies file", () => {
    const dm = getAddress(DEPLOYMENTS.KernelDelegationManager as string);
    const p = readPolicies({ QM_SIGNER_POLICIES_FILE: join(REPO_ROOT, "deploy/config/signer-policies.json") }, join(REPO_ROOT, "deployments/44005.json"));
    const tx = p.sandbox!.tx!;
    expect(p.sandbox!.maxRedelegationCap).toBe(50_000n);
    expect(tx.allow).toEqual([{ to: dm, selectors: [selectorOf("disableDelegation")], label: "KernelDelegationManager" }]);
    expect(tx).toMatchObject({ maxGas: 200_000n, maxValue: 0n });
    expect(parseTxPolicy("issuer", DEPLOYMENTS)).toEqual(tx);
    const disable = encodeFunctionData({ abi: delegationManagerAbi, functionName: "disableDelegation", args: [{ delegate: REALM, delegator: REALM, authority: keccak256(toHex("p")), caveats: [], salt: 1n, signature: "0x" }] });
    expect(disable.slice(0, 10)).toBe(selectorOf("disableDelegation"));
    const ok = { ...base(dm, disable), gasPrice: "1000000000", gas: "120000", value: "0" };
    expect(checkTx(tx, CHAIN_ID, ok)).toMatchObject({ ok: true, target: "KernelDelegationManager" });
    const code = (raw: unknown) => {
      const v = checkTx(tx, CHAIN_ID, raw);
      return v.ok ? "ok" : v.code;
    };
    expect(code({ ...ok, data: encodeFunctionData({ abi: parseAbi(["function enableDelegation((address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature) delegation)"]), functionName: "enableDelegation", args: [{ delegate: REALM, delegator: REALM, authority: keccak256(toHex("p")), caveats: [], salt: 1n, signature: "0x" }] }) })).toBe("tx-selector-not-allowed");
    expect(code({ ...ok, to: BREAKER })).toBe("tx-target-not-allowed");
    expect(code({ ...ok, value: "1" })).toBe("tx-value-not-allowed");
    expect(code({ ...ok, gas: "200001" })).toBe("tx-gas-too-high");
  });

  it("checkTx refuses each disallowed shape with its own code", () => {
    const g = parseTxPolicy("guardian", DEPLOYMENTS);
    const ok = { ...base(BREAKER, quarantine), gasPrice: "1000000000", gas: "100000", value: "0" };
    expect(checkTx(g, CHAIN_ID, ok)).toMatchObject({ ok: true, target: "BreakerRegistry" });
    const code = (raw: unknown, p: typeof g | undefined = g) => {
      const v = checkTx(p, CHAIN_ID, raw);
      return v.ok ? "ok" : v.code;
    };
    expect(checkTx(undefined, CHAIN_ID, ok)).toMatchObject({ ok: false, code: "tx-not-allowed" });
    expect(code({ ...ok, chainId: 44005 })).toBe("wrong-chain");
    expect(code({ ...ok, type: "eip1559" })).toBe("tx-not-legacy");
    expect(code({ ...ok, to: ESCROW })).toBe("tx-target-not-allowed");
    expect(code({ ...ok, data: encodeFunctionData({ abi: breakerAbi, functionName: "setGuardian", args: [REALM, true] }) })).toBe("tx-selector-not-allowed");
    expect(code({ ...ok, data: "0x" })).toBe("tx-selector-not-allowed");
    expect(code({ ...ok, value: "1" })).toBe("tx-value-not-allowed");
    expect(code({ ...ok, gas: "300001" })).toBe("tx-gas-too-high");
    expect(code({ ...ok, gasPrice: (101n * 10n ** 9n).toString() })).toBe("tx-gas-price-too-high");
    expect(code({ ...ok, to: "nope" })).toBe("bad-request");
    expect(code(undefined)).toBe("bad-request");
  });
});

describe("POST /sign-tx through remoteSigner", () => {
  it("the guardian signs a breaker call; the tx recovers to the guardian with the exact fields", async () => {
    const signed = await guardian.signTransaction(base(BREAKER, quarantine));
    const tx = parseTransaction(signed);
    expect(tx.type).toBe("legacy");
    expect(tx.chainId).toBe(CHAIN_ID);
    expect(tx.to).toBe(BREAKER.toLowerCase());
    expect(tx.data).toBe(quarantine);
    expect(tx.nonce).toBe(7);
    expect(tx.gas).toBe(100_000n);
    expect(await recoverTransactionAddress({ serializedTransaction: signed as never })).toBe(guardian.address);
  });

  it("ops signs handleOps on the EntryPoint and release on the escrow, and nothing else", async () => {
    const h = await ops.signTransaction({ ...base(ENTRY_POINT_V07, handleOpsData), gas: 1_500_000n });
    expect(await recoverTransactionAddress({ serializedTransaction: h as never })).toBe(ops.address);
    await ops.signTransaction(base(ESCROW, releaseData));
    expect((await refusal(ops.signTransaction(base(BREAKER, quarantine)))).code).toBe("tx-target-not-allowed");
    expect((await refusal(ops.signTransaction({ ...base(ENTRY_POINT_V07, handleOpsData), gas: 2_000_001n }))).code).toBe("tx-gas-too-high");
  });

  it("refusals: no tx policy, wrong chain, target, selector, plain transfer, value, gas price", async () => {
    const cases: [Promise<unknown>, string, RegExp][] = [
      [cfo.signTransaction(base(BREAKER, quarantine)), "tx-not-allowed", /isn't allowed to sign transactions/],
      [guardian.signTransaction({ ...base(BREAKER, quarantine), chainId: 44005 }), "wrong-chain", /only signs for chain 440050/],
      [guardian.signTransaction(base(ESCROW, releaseData)), "tx-target-not-allowed", /may only call BreakerRegistry/],
      [guardian.signTransaction(base(BREAKER, encodeFunctionData({ abi: breakerAbi, functionName: "setGuardian", args: [REALM, true] }))), "tx-selector-not-allowed", /may not call function/],
      [guardian.signTransaction(base(BREAKER, "0x")), "tx-selector-not-allowed", /plain transfers aren't allowed/],
      [guardian.signTransaction({ ...base(BREAKER, quarantine), value: 1n }), "tx-value-not-allowed", /may not send native value/],
      [guardian.signTransaction({ ...base(BREAKER, quarantine), gasPrice: 10n ** 12n }), "tx-gas-price-too-high", /above this key's cap/],
    ];
    for (const [p, code, reason] of cases) {
      const r = await refusal(p);
      expect(r.code).toBe(code);
      expect(r.reason).toMatch(reason);
    }
  });

  it("refusals are reported to the watchtower and audited; signatures are audited too", async () => {
    const before = reports.length;
    await refusal(guardian.signTransaction(base(ESCROW, releaseData)));
    const e = reports.at(-1)!;
    expect(reports.length).toBe(before + 1);
    expect(e).toMatchObject({ agent: guardian.address, agentName: "guardian", code: "tx-target-not-allowed", source: "signer", kind: "denied" });
    const rows = (await (await fetch(`${url}/audit?agent=guardian&limit=200`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { action: string; outcome: string; code: string | null }[];
    expect(rows.some((r) => r.action === "sign-tx" && r.outcome === "signed")).toBe(true);
    expect(rows.filter((r) => r.action === "sign-tx" && r.outcome === "refused").map((r) => r.code)).toEqual(
      expect.arrayContaining(["wrong-chain", "tx-target-not-allowed", "tx-selector-not-allowed", "tx-value-not-allowed", "tx-gas-price-too-high"]),
    );
  });

  it("bad bodies, unknown keys and scoped tokens", async () => {
    const post = (body: unknown, token = TOKEN) => fetch(`${url}/sign-tx`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const bad = await post({ agent: "guardian", tx: { to: BREAKER } });
    expect(bad.status).toBe(403);
    expect(await bad.json()).toMatchObject({ refused: true, code: "bad-request" });
    expect((await post({ agent: "nobody", tx: {} })).status).toBe(404);
    expect((await post({ agent: "ops", tx: {} }, GUARDIAN_ONLY)).status).toBe(403);
    expect((await fetch(`${url}/sign-tx`, { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("per-key rate limit", async () => {
    await tight.signTransaction(base(BREAKER, quarantine));
    await tight.signTransaction(base(BREAKER, quarantine));
    expect((await refusal(tight.signTransaction(base(BREAKER, quarantine)))).code).toBe("rate-limited");
  });

  it("raw-hash signing stays with Kernel owners: operational keys can't use it", async () => {
    const r = await refusal(guardian.sign({ hash: keccak256(toHex("anything")) }));
    expect(r.code).toBe("not-kernel-owner");
    expect((await refusal(ops.sign({ hash: keccak256(toHex("anything")) }))).code).toBe("not-kernel-owner");
    await expect(cfo.sign({ hash: keccak256(toHex("x")) })).resolves.toMatch(/^0x[0-9a-f]{130}$/);
  });
});
