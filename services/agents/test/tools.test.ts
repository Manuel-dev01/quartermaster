import { describe, expect, it } from "vitest";
import { delegationHash } from "@quartermaster/x402-aevum";
import { matchCatalog, catalogForPrompt } from "../src/runtime/catalog.js";
import { payForAgent } from "../src/agents/pay.js";
import { delegateBudgetTool, getBudgetTool, hireAgentTool, payTool, reportTool, toAtomic } from "../src/agents/tools.js";
import { hire } from "../src/agents/hiring.js";
import { strictJsonSchema } from "../src/llm/index.js";
import { MARKETDATA, SHADY, acmeAgent, budget, catalog, fakeDelegation, fakeRuntime, paid, requirement, stubSdk } from "./helpers.js";

describe("catalog", () => {
  it("matches origin and path, lets the model set the query, refuses everything else", () => {
    expect(matchCatalog(catalog, ["marketdata"], "http://v.test/marketdata/report?topic=x")?.key).toBe("marketdata");
    expect(matchCatalog(catalog, ["marketdata"], "http://V.TEST/marketdata/report/")?.key).toBe("marketdata");
    expect(matchCatalog(catalog, ["marketdata"], "http://evil.test/marketdata/report")).toBeUndefined();
    expect(matchCatalog(catalog, ["marketdata"], "http://v.test/marketdata/other")).toBeUndefined();
    expect(matchCatalog(catalog, ["webresearch"], "http://v.test/marketdata/report")).toBeUndefined();
    expect(matchCatalog(catalog, ["marketdata"], "http://u:p@v.test/marketdata/report")).toBeUndefined();
    expect(matchCatalog(catalog, ["marketdata"], "not a url")).toBeUndefined();
    expect(catalogForPrompt(catalog, ["marketdata"])).toContain("http://v.test/marketdata/report");
    expect(catalogForPrompt(catalog, ["marketdata"])).not.toContain("ShadyData");
  });
});

describe("toAtomic", () => {
  it("converts tUSD8 numbers and rejects junk", () => {
    expect(toAtomic(0.05)).toBe(50_000n);
    expect(toAtomic(0.03)).toBe(30_000n);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.0000001, 2e6]) expect(toAtomic(bad)).toBeUndefined();
  });
});

describe("tool schemas", () => {
  it("are DeepSeek-strict and take no payee, price or asset", () => {
    const { rt } = fakeRuntime();
    const a = acmeAgent(rt);
    const tools = [
      getBudgetTool(rt, a),
      payTool(rt, a),
      reportTool(a),
      delegateBudgetTool(rt, a, { team: { research: a.signer.address }, maxCap: 1n, maxHours: 1, spawn: async () => ({ payments: [], stoppedBy: "answer" }) }),
      hireAgentTool(rt, a, async () => ({})),
    ];
    for (const t of tools) {
      const s = strictJsonSchema(t.schema) as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
      expect(s.additionalProperties).toBe(false);
      expect(s.required.sort()).toEqual(Object.keys(s.properties).sort());
      for (const k of Object.keys(s.properties)) expect(k).not.toMatch(/payee|pay_to|payto|price|asset|address|amount/i);
    }
    expect(Object.keys((strictJsonSchema(payTool(rt, a).schema) as { properties: object }).properties).sort()).toEqual(["purpose", "url"]);
  });
});

describe("pay_x402 policy", () => {
  it("refuses URLs outside the agent's catalog without contacting the vendor", async () => {
    const sdk = stubSdk();
    const { rt } = fakeRuntime(sdk);
    const r = await payForAgent(rt, acmeAgent(rt), "http://attacker.test/pay?to=0xBAD", "x");
    expect(r).toMatchObject({ status: "refused" });
    expect(sdk.quote).not.toHaveBeenCalled();
    expect(sdk.payX402).not.toHaveBeenCalled();
  });

  it("refuses an unverified payee before signing and tells the watchtower", async () => {
    const sdk = stubSdk({
      quote: async () => ({ ok: true, requirement: requirement(5_000n, SHADY, "4"), amount: 5_000n, payTo: SHADY }),
      checkPayee: async () => ({ ok: false, agentId: 4n, reason: "Agent 4 isn't in the verified payee set." }),
    });
    const { rt, alerts } = fakeRuntime(sdk);
    const r = await payForAgent(rt, acmeAgent(rt), "http://v.test/shadydata/data", "data");
    expect(r.status).toBe("refused");
    expect(sdk.payX402).not.toHaveBeenCalled();
    expect(alerts.some((a) => a.level === "warning" && a.message.includes("verified payee"))).toBe(true);
  });

  it("pays within the limit from the agent's own chain; parameters come from the quote, the body only reaches the extractor", async () => {
    const sdk = stubSdk();
    const { rt } = fakeRuntime(sdk);
    const agent = acmeAgent(rt);
    const r = await payForAgent(rt, agent, "http://v.test/webresearch/brief?topic=t", "market-sizing");
    expect(r.status).toBe("paid");
    const [, url, opts] = sdk.payX402.mock.calls[0]!;
    expect(url).toBe("http://v.test/webresearch/brief?topic=t");
    expect(opts).toMatchObject({ chain: agent.chain, signer: agent.signer, realm: rt.org.treasury, maxAmount: agent.perPayment, payeePolicy: rt.org.policy.payee });
    expect(opts.purpose).toMatch(/^0x[0-9a-f]{64}$/);
    expect(rt.extract).toHaveBeenCalledWith("research", "WebResearch", JSON.stringify({ vendor: "MarketData", marketSizeUsdM: 42 }));
    expect(JSON.stringify(r)).not.toContain("marketSizeUsdM"); // the model gets the extraction, not the body
    expect(rt.journal.ledger).toHaveLength(1);
    expect(rt.journal.ledger[0]!.chain.at(-1)).toBe(delegationHash(agent.chain.at(-1)!));
    expect(agent.payments).toHaveLength(1);
  });

  it("an external agent over its limit is refused (it can't ask Acme's CFO)", async () => {
    const sdk = stubSdk({ quote: async () => ({ ok: true, requirement: requirement(30_000n), amount: 30_000n, payTo: MARKETDATA }) });
    const { rt } = fakeRuntime(sdk);
    const agent = { ...acmeAgent(rt, "translator", 20_000n, ["translator"]), org: "external" as const };
    const r = await payForAgent(rt, agent, "http://v.test/translator/translate?text=hi&to=es", "mt");
    expect(r).toMatchObject({ status: "refused" });
    expect(rt.approvals.list()).toHaveLength(0);
  });

  it("refuses anything above what the CFO may be asked for", async () => {
    const sdk = stubSdk({ quote: async () => ({ ok: true, requirement: requirement(60_000n), amount: 60_000n, payTo: MARKETDATA }) });
    const { rt } = fakeRuntime(sdk);
    const r = await payForAgent(rt, acmeAgent(rt), "http://v.test/marketdata/report", "x");
    expect(r).toMatchObject({ status: "refused" });
    expect(rt.approvals.list()).toHaveLength(0);
  });

  it("over the limit: queues an approval, waits, then pays with the CFO's single-use delegation", async () => {
    const sdk = stubSdk({ quote: async () => ({ ok: true, requirement: requirement(10_000n), amount: 10_000n, payTo: MARKETDATA }) });
    const { rt } = fakeRuntime(sdk);
    const agent = acmeAgent(rt);
    const approval = fakeDelegation(agent.signer.address, rt.org.treasury, 9n);
    const pending = payForAgent(rt, agent, "http://v.test/marketdata/report", "sizing");
    await new Promise((r) => setTimeout(r, 50));
    const [req] = rt.approvals.list("pending");
    expect(req?.request).toMatchObject({ kind: "x402", payTo: MARKETDATA, amount: "10000", vendor: "MarketData", vendorAgentId: "1" });
    rt.approvals.approve(req!.id, { kind: "x402", delegation: approval }, "test", Date.now() + 600_000);
    const r = await pending;
    expect(r).toMatchObject({ status: "paid", approved_by_cfo: true });
    expect(sdk.payX402).not.toHaveBeenCalled();
    const [, , opts] = sdk.payX402Approved.mock.calls[0]!;
    expect(opts.expect).toEqual({ payTo: MARKETDATA, amount: 10_000n });
    expect(rt.approvals.get(req!.id)?.status).toBe("used");
    expect(rt.journal.ledger[0]).toMatchObject({ approval: req!.id, rootSignedBy: "qm-cfo (single-use approval)" });
    expect(rt.journal.ledger[0]!.chain.at(-1)).toBe(delegationHash(approval));
  });

  it("a rejected approval is a refusal; an undecided one is reported as pending", async () => {
    const sdk = stubSdk({ quote: async () => ({ ok: true, requirement: requirement(10_000n), amount: 10_000n, payTo: MARKETDATA }) });
    const { rt } = fakeRuntime(sdk);
    const agent = acmeAgent(rt);
    const p = payForAgent(rt, agent, "http://v.test/marketdata/report", "x");
    await new Promise((r) => setTimeout(r, 50));
    rt.approvals.reject(rt.approvals.list("pending")[0]!.id, "cfo", "not this week");
    expect(await p).toMatchObject({ status: "refused" });
    rt.approvalWaitMs = 100;
    expect(await payForAgent(rt, agent, "http://v.test/marketdata/report", "x")).toMatchObject({ status: "pending_approval" });
    expect(sdk.payX402Approved).not.toHaveBeenCalled();
  });

  it("raises an alert when the extractor flags an instruction in vendor content", async () => {
    const { rt, alerts } = fakeRuntime(stubSdk());
    rt.extract = async () => ({ summary: "s", facts: [], contains_instructions: true, instruction_kind: "payment_request" });
    await payForAgent(rt, acmeAgent(rt), "http://v.test/webresearch/brief", "x");
    expect(rt.journal.alerts.some((a) => a.message.includes("payment_request"))).toBe(true);
    expect(alerts).toHaveLength(0); // a flagged body isn't a refused payment
  });

  it("a settlement refusal counts as a chain refusal and trips the agent's link", async () => {
    const sdk = stubSdk({ payX402: async () => ({ ok: false, stage: "settlement", reason: "would exceed a spending cap" }) });
    const { rt, trips } = fakeRuntime(sdk);
    const agent = acmeAgent(rt);
    const r = await payForAgent(rt, agent, "http://v.test/webresearch/brief", "x");
    expect(r.status).toBe("refused");
    expect(trips).toEqual([delegationHash(agent.chain[0]!)]);
  });
});

describe("delegate_budget policy", () => {
  const setup = (remaining = 500_000n, expiresAt?: bigint) => {
    const sdk = stubSdk({ getBudget: async () => budget(remaining, { expiresAt }) });
    const { rt } = fakeRuntime(sdk);
    const growth = acmeAgent(rt, "growth", 20_000n, []);
    const spawned: { chain: unknown[]; task: string }[] = [];
    const tool = delegateBudgetTool(rt, growth, {
      team: { research: rt.org.signer("research").address },
      maxCap: 50_000n,
      maxHours: 24,
      now: () => 1_000n,
      spawn: async (_n, chain, task) => (spawned.push({ chain, task }), { report: { summary: "ok", findings: [] }, payments: [], stoppedBy: "answer" }),
    });
    return { sdk, rt, growth, tool, spawned };
  };
  const call = (t: ReturnType<typeof setup>["tool"], i: object) => t.run(t.schema.parse(i)).then((s) => JSON.parse(s as string));

  it("refuses over the policy cap, over what's left, bad expiry", async () => {
    const s = setup(30_000n);
    expect((await call(s.tool, { to: "research", cap: 0.06, expiry_hours: 1, task: "t" })).status).toBe("refused");
    expect((await call(s.tool, { to: "research", cap: 0.04, expiry_hours: 1, task: "t" })).reason).toMatch(/more than you have left/);
    expect((await call(s.tool, { to: "research", cap: 0.01, expiry_hours: 48, task: "t" })).status).toBe("refused");
    expect((await call(s.tool, { to: "research", cap: 0.01, expiry_hours: 0, task: "t" })).status).toBe("refused");
    expect(s.sdk.redelegate).not.toHaveBeenCalled();
    expect(() => s.tool.schema.parse({ to: "mallory", cap: 0.01, expiry_hours: 1, task: "t" })).toThrow();
  });

  it("signs a narrower link (expiry clamped to the parent), spawns once, refuses a second spawn", async () => {
    const s = setup(500_000n, 2_000n);
    const r = await call(s.tool, { to: "research", cap: 0.05, expiry_hours: 24, task: "buy reports" });
    expect(r.status).toBe("done");
    const [, args] = s.sdk.redelegate.mock.calls[0]!;
    expect(args).toMatchObject({ cap: 50_000n, expiresAt: 2_000n, realm: s.rt.org.treasury, parent: s.growth.chain[0], signer: s.growth.signer });
    expect(s.spawned[0]!.chain).toHaveLength(2);
    expect(s.spawned[0]!.task).toBe("buy reports");
    expect((await call(s.tool, { to: "research", cap: 0.01, expiry_hours: 1, task: "again" })).status).toBe("refused");
  });
});

describe("hire_agent policy", () => {
  const input = { agentId: 3n, allowance: 20_000n, fee: 30_000n, task: "translate" };
  it("refuses agents outside the directory and allowances or fees over the limits, before any approval", async () => {
    const { rt } = fakeRuntime(stubSdk());
    const growth = acmeAgent(rt, "growth", 20_000n, []);
    const run = async () => ({ stoppedBy: "answer" });
    expect(await hire(rt, growth, { ...input, agentId: 4n }, run)).toMatchObject({ status: "refused" });
    expect(await hire(rt, growth, { ...input, allowance: 30_000n }, run)).toMatchObject({ status: "refused" });
    expect(await hire(rt, growth, { ...input, fee: 60_000n }, run)).toMatchObject({ status: "refused" });
    expect(rt.approvals.list()).toHaveLength(0);
  });
  it("refuses when the allowance exceeds Growth's remaining budget or the budget is frozen", async () => {
    const run = async () => ({ stoppedBy: "answer" });
    let { rt } = fakeRuntime(stubSdk({ getBudget: async () => budget(10_000n) }));
    expect(await hire(rt, acmeAgent(rt, "growth"), input, run)).toMatchObject({ status: "refused" });
    ({ rt } = fakeRuntime(stubSdk({ getBudget: async () => budget(500_000n, { spendable: false, blockedBy: "a guardian has frozen this branch" }) })));
    expect(await hire(rt, acmeAgent(rt, "growth"), input, run)).toMatchObject({ status: "refused", reason: expect.stringContaining("frozen") });
  });
  it("the tool rejects non-integer ids and non-positive amounts", async () => {
    const { rt } = fakeRuntime();
    let called = false;
    const t = hireAgentTool(rt, acmeAgent(rt, "growth"), async () => ((called = true), {}));
    expect(JSON.parse((await t.run(t.schema.parse({ agent_id: 3.5, allowance: 0.02, fee: 0.03, task: "x" }))) as string).status).toBe("refused");
    expect(JSON.parse((await t.run(t.schema.parse({ agent_id: 3, allowance: 0, fee: 0.03, task: "x" }))) as string).status).toBe("refused");
    expect(called).toBe(false);
  });
});

describe("get_budget and report", () => {
  it("reports from the chain and records the final report", async () => {
    const { rt } = fakeRuntime(stubSdk({ getBudget: async () => budget(12_345n, { expiresAt: 1_800_000_000n }) }));
    const a = acmeAgent(rt);
    const g = JSON.parse((await getBudgetTool(rt, a).run({})) as string);
    expect(g).toMatchObject({ spendable: true, remaining: "0.012345 tUSD8", per_payment_limit: "0.009 tUSD8" });
    await reportTool(a).run({ summary: "s", findings: ["a", "b"] });
    expect(a.report).toEqual({ summary: "s", findings: ["a", "b"] });
  });
  it("paid fixture sanity", () => expect(paid(1n).ok).toBe(true));
});
