// The ledger read filters (contract zod). Anything these let through reaches Postgres, so an accepted
// value the database would reject is a 500.
import { describe, it, expect } from "vitest";
import { securityActivityQuerySchema, securityEventsQuerySchema } from "./security.js";

const schemas = [["events", securityEventsQuerySchema], ["activity", securityActivityQuerySchema]] as const;

describe.each(schemas)("%s query", (_name, schema) => {
  const ok = (query: Record<string, string>) => schema.safeParse(query).success;

  it.each([
    "0.0.0.0/0", "10.0.0.0/8", "198.51.100.77/32", "192.168.1.128/25",
    "::/0", "2001:db8:1:2::/64", "2001:DB8::/32", "2001:db8::1/128", "::ffff:10.0.0.0/104", "1:2:3:4:5:6:7::/112",
  ])("accepts ipRange %s", (ipRange) => {
    expect(ok({ ipRange })).toBe(true);
  });

  it.each([
    "", "nonsense", "10.0.0.0", "10.0.0.0/", "/8", "10.0.0.0/33", "10.0.0.0/-1", "10.0.0.0/08", "10.0.0.0/8/8",
    "10.0.0.0/8 ", "010.0.0.0/8", "::/129", "fe80::%eth0/64",
    // Host bits set: Postgres refuses these as cidr.
    "10.0.0.1/8", "192.168.1.129/25", "0.0.0.1/0", "2001:db8::1/64", "::ffff:10.0.0.1/104",
  ])("rejects ipRange %j", (ipRange) => {
    expect(ok({ ipRange })).toBe(false);
  });

  it("allows page and limit, and rejects any other unknown name", () => {
    expect(ok({ page: "2", limit: "50" })).toBe(true);
    expect(ok({ profileid: "x" })).toBe(false);
  });
});
