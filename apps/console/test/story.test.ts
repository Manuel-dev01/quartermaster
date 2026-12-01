/** /story: the recorded run is contract-valid, and both it and the mock's showcase events reach all 13 beats. */
import { RunEvent } from "@quartermaster/api";
import { describe, expect, it } from "vitest";
import { buildBeats, stateAt } from "../src/app/story/beats";
import { RECORDED_RUN } from "../src/app/story/recorded";
import { createGatewayClient } from "../src/lib/api";
import { mockFetch } from "../src/mocks/gateway";

describe("story beats", () => {
  it("the recorded run is schema-valid RunEvents ending in a passing done event", () => {
    for (const e of RECORDED_RUN.events) expect(() => RunEvent.parse(e)).not.toThrow();
    const last = RECORDED_RUN.events.at(-1)!;
    expect(last.done).toBe(true);
    expect(last.pass).toBe(true);
  });

  it("finds every beat in the recorded run, in order, with the real numbers", () => {
    const beats = buildBeats(RECORDED_RUN.events);
    expect(beats.map((b) => !!b.event)).toEqual(Array(13).fill(true));
    const seqs = beats.map((b) => b.event!.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(beats.find((b) => b.id === "web")!.short).toBe("Research buys a WebResearch brief, 0.008.");
    expect(beats.find((b) => b.id === "blocked")!.short).toBe("Hijacked agent tries to pay. Refused ×2.");
    expect(beats.find((b) => b.id === "blocked")!.tx).toBe("0x84a76908e69dea49fb439d1b6da9bff50244042c7bf58ce13ab491d74c936e19");
    const end = stateAt(RECORDED_RUN.events, Infinity);
    expect(end.research.spent).toBe(18_000n);
    expect(end.translator.spent).toBe(20_000n);
    expect(end.paidOut).toBe(68_000n); // the treasury went from 0.107 to 0.039
    expect(end.translator.escrowState).toBe("released");
    expect([end.growth.status, end.research.status, end.translator.status]).toEqual(["frozen", "frozen", "frozen"]);
    expect(end.ledger.map((r) => r.payee)).toEqual(["WebResearch", "MarketData", "Translator"]);
  });

  it("shows the tree as it was at a beat, not at the end", () => {
    const beats = buildBeats(RECORDED_RUN.events);
    const atWeb = stateAt(RECORDED_RUN.events, beats.find((b) => b.id === "web")!.event!.seq);
    expect(atWeb.research.spent).toBe(8_000n);
    expect(atWeb.research.status).toBe("active");
    expect(atWeb.translator.shown).toBe(false);
    expect(atWeb.approval).toBe("approved");
  });

  it("reaches every beat from the mock gateway's showcase run (mock mode)", async () => {
    const g = createGatewayClient({ baseUrl: "http://mock.gateway", fetch: mockFetch({ latencyMs: 0, eventDelayMs: 1 }), mock: true });
    const r = await g.runShowcase();
    const events: RunEvent[] = [];
    await g.streamRun(r.eventsUrl, (e) => events.push(e));
    const beats = buildBeats(events);
    expect(beats.filter((b) => !b.event).map((b) => b.id)).toEqual([]);
  });
});
