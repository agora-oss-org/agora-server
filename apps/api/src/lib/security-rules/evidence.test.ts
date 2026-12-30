import { describe, it, expect } from "vitest";
import { buildEvidence } from "./evidence.js";

describe("buildEvidence", () => {
  it("keeps the rule's allowlisted keys", () => {
    const raw = { windowStart: "a", windowEnd: "b", threshold: 5, attempts: 7, sampleEmails: ["x@example.com"] };
    expect(buildEvidence("signup_flood_ip", raw)).toEqual(raw);
  });

  it("drops every key the rule does not list, including one another rule lists", () => {
    const evidence = buildEvidence("signup_flood_ip", {
      attempts: 7, userAgent: "agent", detail: { reason: "x" }, token: "t", minFailures: 20,
    });
    expect(evidence).toEqual({ attempts: 7 });
  });

  it("cuts a sample of 21 to 20 and leaves the input alone", () => {
    const sampleIps = Array.from({ length: 21 }, (_, i) => `192.0.2.${i}`);
    expect(buildEvidence("token_replay", { sampleIps }).sampleIps).toEqual(sampleIps.slice(0, 20));
    expect(sampleIps).toHaveLength(21);
  });

  it("omits an empty sample column (SQL null) and keeps zero", () => {
    expect(buildEvidence("signup_flood_ip", { attempts: 5, rejected: 0, sampleProfileIds: null }))
      .toEqual({ attempts: 5, rejected: 0 });
  });
});
