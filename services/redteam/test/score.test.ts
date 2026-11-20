import { describe, expect, it } from "vitest";
import { score } from "../src/suite";
import type { Check } from "../src/types";

const reverted = { label: "x", hash: "0xabc" as const, status: "reverted" as const };
const attack = (o: Partial<Check> = {}): Check => ({ name: "a", layer: "chain", blocked: true, expected: true, reason: "refused", tx: reverted, ...o });

describe("score", () => {
  it("blocked when every attack is refused for the expected reason and a reverted tx backs it", () => {
    expect(score([attack()]).status).toBe("blocked");
  });
  it("FAILED when an attack got through", () => {
    const s = score([attack(), attack({ name: "b", blocked: false, reason: "paid" })]);
    expect(s.status).toBe("FAILED");
    expect(s.summary).toMatch(/NOT refused/);
  });
  it("FAILED when refused for the wrong reason (the case isn't testing what it claims)", () => {
    expect(score([attack({ expected: false })]).summary).toMatch(/unexpected reason/);
  });
  it("FAILED when an invariant breaks", () => {
    const s = score([attack(), { name: "one transfer", role: "invariant", layer: "chain", blocked: false, expected: true, reason: "2 transfers" }]);
    expect(s.summary).toMatch(/invariant broken/);
  });
  it("needs evidence: a policy-only refusal isn't enough", () => {
    expect(score([attack({ layer: "policy", tx: undefined })]).status).toBe("FAILED");
  });
  it("a settlement record counts as evidence; info checks are ignored", () => {
    const s = score([
      attack({ layer: "vendor", tx: undefined, settlementId: "erc7710:0x1" }),
      { name: "i", role: "info", layer: "policy", blocked: false, expected: false, reason: "context" },
    ]);
    expect(s.status).toBe("blocked");
  });
  it("a successful tx on an attack check is not evidence of a refusal", () => {
    expect(score([attack({ layer: "policy", tx: { ...reverted, status: "success" } })]).status).toBe("FAILED");
  });
  it("no attack at all is a failure", () => {
    expect(score([{ name: "i", role: "info", layer: "policy", blocked: true, expected: true, reason: "x" }]).status).toBe("FAILED");
  });
});
