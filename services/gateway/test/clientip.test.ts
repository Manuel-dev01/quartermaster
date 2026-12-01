import { describe, expect, it } from "vitest";
import { clientIpFromForwarded } from "../src/app";

describe("client IP behind trusted proxies (QM-03)", () => {
  it("ignores entries a client prepends", () => {
    // client sent "1.1.1.1"; Railway appended the real client 203.0.113.7; the edge appended Railway's proxy 10.0.0.2
    expect(clientIpFromForwarded("1.1.1.1, 203.0.113.7, 10.0.0.2", 2)).toBe("203.0.113.7");
    expect(clientIpFromForwarded("9.9.9.9, 8.8.8.8, 203.0.113.7, 10.0.0.2", 2)).toBe("203.0.113.7");
  });
  it("handles short chains and one hop", () => {
    expect(clientIpFromForwarded("203.0.113.7, 10.0.0.2", 2)).toBe("203.0.113.7");
    expect(clientIpFromForwarded("10.0.0.2", 2)).toBe("10.0.0.2");
    expect(clientIpFromForwarded("1.1.1.1, 203.0.113.7", 1)).toBe("203.0.113.7");
    expect(clientIpFromForwarded(undefined, 2)).toBeUndefined();
    expect(clientIpFromForwarded(" , ", 2)).toBeUndefined();
  });
});
