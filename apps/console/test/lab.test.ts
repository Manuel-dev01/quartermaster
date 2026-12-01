/** Lab screens: the red-team stream reducer (real gateway lines and the mock) and the policy draft helpers. */
import { describe, expect, it } from "vitest";
import type { RunEvent } from "@quartermaster/api";
import { foldRun, tally } from "../src/app/console/redteam/cases";
import { CASES, RECORDED } from "../src/app/console/redteam/recorded";
import { formFromPolicy, isGuardianAction, plainLines, policyFromForm } from "../src/app/console/policy/draft";
import { createGatewayClient } from "../src/lib/api";
import { mockFetch } from "../src/mocks/gateway";

const TX1 = `0x${"a".repeat(64)}`;
const TX2 = `0x${"b".repeat(64)}`;
let seq = 0;
const ev = (p: Partial<RunEvent>): RunEvent => ({ runId: "r", seq: seq++, at: new Date().toISOString(), actor: "redteam", step: "", status: "info", note: null, tx: null, explorerUrl: null, done: false, pass: null, ...p });

describe("red-team stream reducer", () => {
  it("folds the real gateway's parsed log lines into per-case results", () => {
    const events = [
      ev({ actor: "gateway", step: "start redteam", status: "started" }),
      ev({ step: "01-injection", status: "running", note: CASES[0]!.title }),
      ev({ actor: "facilitator", step: "A leaf signed for the attacker anyway", status: "blocked", note: "payee isn't verified" }),
      ev({ actor: "policy", step: "Hijacked planner", status: "blocked", note: "x", tx: TX2, explorerUrl: `https://e/tx/${TX2}` }),
      ev({ actor: "chain", step: "Compromised Research agent submits redeemDelegations", status: "blocked", note: "r", tx: TX1, explorerUrl: `https://e/tx/${TX1}` }),
      ev({ step: "case result", status: "blocked", note: "The payee isn't on the verified payee list for this budget. (VerifiedPayeeEnforcer:payee-not-verified)" }),
      ev({ step: "02-lookalike", status: "running", note: CASES[1]!.title }),
    ];
    const live = foldRun(events, true);
    expect(live["01-injection"]).toMatchObject({ status: "blocked", tx: TX1 });
    expect(live["01-injection"]!.reason).toMatch(/VerifiedPayeeEnforcer/);
    expect(live["02-lookalike"]!.status).toBe("running");
    expect(live["03-over-delegation"]!.status).toBe("queued");
    const done = foldRun([...events, ev({ step: "case result", status: "FAILED", note: "NOT refused" }), ev({ step: "08-relayer-outage", status: "skipped", note: "Fork-only" }), ev({ step: "01-injection", status: "blocked", note: "summary" })], false);
    expect(done["02-lookalike"]!.status).toBe("failed");
    expect(done["08-relayer-outage"]!.status).toBe("skipped");
    expect(done["01-injection"]!.tx).toBe(TX1); // the closing summary keeps the chain tx
    expect(done["05-replay"]!.status).toBe("idle");
    expect(tally(done)).toMatchObject({ blocked: 1, bad: 1, skipped: 1, ran: 2 });
  });

  it("folds the mock gateway's run end to end", async () => {
    const g = createGatewayClient({ baseUrl: "http://mock.gateway", fetch: mockFetch({ latencyMs: 0, eventDelayMs: 1 }), mock: true });
    const started = await g.runRedteam();
    const events: RunEvent[] = [];
    await g.streamRun(started.eventsUrl, (e) => void events.push(e));
    const r = foldRun(events, false);
    const t = tally(r);
    expect(t.blocked).toBe(7);
    expect(t.bad).toBe(0);
    expect(r["04-runaway-loop"]!.tx).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("matches the recorded evidence: 7 blocked, 2 fork-only skipped", () => {
    expect(tally(RECORDED.results)).toMatchObject({ blocked: 7, skipped: 2, bad: 0 });
    expect(CASES).toHaveLength(9);
  });
});

describe("policy draft helpers", () => {
  const policy = { delegateLabel: "Research", cap: "5000000", period: { amount: "5000000", seconds: 86_400 }, expiresInSeconds: 86_400, maxPerPayment: null, payees: "erc8004-verified" as const, minReputation: 80 };

  it("round-trips a preview through the editable form", () => {
    const f = formFromPolicy(policy);
    expect(f).toMatchObject({ to: "Research", cap: "5", period: "day", periodAmount: "5", hours: "24", maxPer: "", minRep: "80" });
    expect(policyFromForm(f).policy).toEqual(policy);
  });

  it("reports bad fields in plain words and refuses to build a policy", () => {
    const f = { ...formFromPolicy(policy), cap: "abc", hours: "0", minRep: "101" };
    const r = policyFromForm(f);
    expect(r.policy).toBeNull();
    expect(Object.keys(r.errors).sort()).toEqual(["cap", "hours", "minRep"]);
  });

  it("writes the gateway's plain-English lines", () => {
    expect(plainLines({ ...policy, maxPerPayment: "1000000" })).toEqual([
      "Research may spend at most 5 tUSD8 in total.",
      "At most 5 tUSD8 every 1 day(s).",
      "No single payment above 1 tUSD8.",
      "Expires 1 day(s) after signing.",
      "Only ERC-8004-verified agents with reputation ≥ 80 can be paid.",
      "A guardian can freeze it instantly. Nothing is signed until you approve it.",
    ]);
  });

  it("spots guardian actions", () => {
    expect(isGuardianAction("Freeze anything that pays an unverified vendor")).toBe(true);
    expect(isGuardianAction("Give Research $5 a day for data vendors only, for 24 hours")).toBe(false);
  });
});
