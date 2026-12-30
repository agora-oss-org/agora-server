import { describe, it, expect } from "vitest";
import {
  SECURITY_EVENT_TYPES as CONTRACT_EVENT_TYPES, SECURITY_ROUTE_CLASSES,
  securityActivityQuerySchema, securityEventsQuerySchema,
} from "@agora-server/contract";
import { SECURITY_EVENT_TYPES } from "@agora/core/db/schema";
import { ROUTE_CLASSES } from "@agora/core/lib/security-activity";
import { shapeSecurityActivity, shapeSecurityEvent } from "./shape-security.js";

const at = new Date("2026-12-29T10:11:12.345Z");

describe("security ledger shapers", () => {
  it("shapes an event: ISO date, camelCase keys, no project id", () => {
    expect(shapeSecurityEvent({
      id: "e1", projectId: "p1", occurredAt: at, eventType: "login", outcome: "failure", profileId: null,
      ip: "203.0.113.9", userAgent: "agent/1", deviceId: null, identifier: "jane@example.com",
      service: "api", detail: { reason: "invalid-credentials" },
    })).toStrictEqual({
      id: "e1", occurredAt: "2026-12-29T10:11:12.345Z", type: "login", outcome: "failure", profileId: null,
      ip: "203.0.113.9", userAgent: "agent/1", deviceId: null, identifier: "jane@example.com",
      service: "api", detail: { reason: "invalid-credentials" },
    });
  });

  it("shapes an activity bucket: ISO hour, camelCase counters, no project id", () => {
    expect(shapeSecurityActivity({
      projectId: "p1", hour: new Date("2026-12-29T10:00:00Z"), profileId: "u1", ip: null, routeClass: "auth",
      isWrite: true, requests: 9, denied: 1, notFound: 2, rateLimited: 3, errors: 4,
    })).toStrictEqual({
      hour: "2026-12-29T10:00:00.000Z", profileId: "u1", ip: null, routeClass: "auth",
      isWrite: true, requests: 9, denied: 1, notFound: 2, rateLimited: 3, errors: 4,
    });
  });
});

// The contract cannot import @agora/core, so it carries copies of these lists.
describe("contract literals match the kernel's", () => {
  it("event types", () => expect(CONTRACT_EVENT_TYPES).toEqual(SECURITY_EVENT_TYPES));
  it("route classes", () => expect(SECURITY_ROUTE_CLASSES).toEqual(ROUTE_CLASSES));
});

describe("security ledger query schemas", () => {
  it("accepts an empty query", () => {
    expect(securityEventsQuerySchema.parse({})).toEqual({});
    expect(securityActivityQuerySchema.parse({})).toEqual({});
  });

  it("trims and lower-cases identifier, and normalises timestamps", () => {
    expect(securityEventsQuerySchema.parse({ identifier: "  Jane@Example.COM ", since: "2026-12-29T10:00Z" }))
      .toEqual({ identifier: "jane@example.com", since: "2026-12-29T10:00:00.000Z" });
  });

  // The last few pass zod's own format checks but are rejected by Postgres (a 500 if let through).
  it.each([
    ["type", "nonsense"], ["type", ""], ["outcome", "maybe"], ["profileId", "x"], ["ip", "not-an-ip"],
    ["ip", "203.0.113.0/24"], ["since", "yesterday"], ["until", "2026-02-30T00:00:00Z"],
    ["identifier", "   "], ["identifier", "a".repeat(321)],
    ["ip", "fe80::1%eth0"], ["identifier", "a\0b"], ["since", "0000-01-01T00:00:00Z"],
  ])("rejects events %s=%j", (key, value) => {
    expect(securityEventsQuerySchema.safeParse({ [key]: value }).success).toBe(false);
  });

  it.each([
    ["routeClass", "nonsense"], ["profileId", "x"], ["ip", "not-an-ip"], ["since", "yesterday"], ["until", "x"],
  ])("rejects activity %s=%j", (key, value) => {
    expect(securityActivityQuerySchema.safeParse({ [key]: value }).success).toBe(false);
  });
});
