import { describe, it, expect } from "vitest";
import { clientIp, ledgerIp } from "./client-ip.js";

describe("ledgerIp", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["1.1.1.1, 203.0.113.7", "203.0.113.7"], // left-most client value ignored
    ["2001:db8::1", "2001:db8::1"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["::FFFF:203.0.113.7", "203.0.113.7"],
    ["[2001:db8::1]", "2001:db8::1"],
    ["203.0.113.7:54321", "203.0.113.7"],
  ])("normalises %s", (xff, expected) => {
    expect(ledgerIp(xff, undefined, 1)).toBe(expected);
  });

  it("returns null when there is no address at all", () => {
    expect(ledgerIp(undefined, undefined, 1)).toBeNull();
    expect(ledgerIp("", "", 1)).toBeNull();
  });

  it("returns null on a chain shorter than the trusted hops", () => {
    expect(ledgerIp("203.0.113.7", undefined, 2)).toBeNull();
  });

  it.each([
    "not-an-ip",
    "unknown",
    "[]",
    "[not-an-ip]",
    "999.1.1.1",
    "not-an-ip:80",
    "::ffff:999.1.1.1",
    "203.0.113.7'; drop table x;--",
    // isIP() accepts a zone id, but Postgres `inet` does not — storing it would fail the insert.
    "fe80::1%eth0",
    "x".repeat(100_000),
  ])("returns null for junk %#", (xff) => {
    expect(ledgerIp(xff, undefined, 1)).toBeNull();
  });

  it("applies the same validation to the X-Real-IP fallback", () => {
    expect(ledgerIp(undefined, " 203.0.113.7 ", 1)).toBe("203.0.113.7");
    expect(ledgerIp(undefined, "nope", 1)).toBeNull();
  });
});

describe("clientIp", () => {
  it('still returns "unknown" when nothing is available', () => {
    expect(clientIp(undefined, undefined, 1)).toBe("unknown");
  });
});
