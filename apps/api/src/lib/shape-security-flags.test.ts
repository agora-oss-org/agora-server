import { describe, it, expect } from "vitest";
import { RULE_TITLES, SECURITY_RULES } from "@agora-server/contract";
import { shapeSecurityFlag } from "./shape-security-flags.js";

const at = (day: number) => new Date(Date.UTC(2026, 11, day, 10, 11, 12, 345));
const iso = (day: number) => at(day).toISOString();

const row: Parameters<typeof shapeSecurityFlag>[0] = {
  id: "f1", projectId: "p1", source: "ledger", rule: "login_guessing_source", severity: "high", status: "open",
  subjectType: "ip", subjectValue: "203.0.113.9", count: 12, peakCount: 15, evidence: { failures: 12, emails: ["a@example.com"] },
  firstSeenAt: at(1), lastSeenAt: at(2), alertSeverity: null, dismissedById: null, dismissedAt: null,
  suppressUntil: null, note: null, createdAt: at(3), updatedAt: at(4),
};
const shaped = {
  id: "f1", source: "ledger", rule: "login_guessing_source", ruleTitle: "Password guessing", severity: "high", status: "open",
  subjectType: "ip", subjectValue: "203.0.113.9", count: 12, peakCount: 15, evidence: { failures: 12, emails: ["a@example.com"] },
  firstSeenAt: iso(1), lastSeenAt: iso(2), alerted: false, alertSeverity: null, dismissedById: null, dismissedAt: null,
  suppressUntil: null, note: null, createdAt: iso(3), updatedAt: iso(4),
};

describe("shapeSecurityFlag", () => {
  it("shapes an open flag: ISO dates, the rule's title, no project id", () => {
    expect(shapeSecurityFlag(row)).toStrictEqual(shaped);
  });

  it("shapes a dismissed, alerted flag", () => {
    expect(shapeSecurityFlag({
      ...row, status: "dismissed", alertSeverity: "medium", dismissedById: "u1", dismissedAt: at(5), suppressUntil: at(6), note: "mine",
    })).toStrictEqual({
      ...shaped, status: "dismissed", alerted: true, alertSeverity: "medium", dismissedById: "u1", dismissedAt: iso(5),
      suppressUntil: iso(6), note: "mine",
    });
  });

  it("does not pass on a column added later", () => {
    expect(shapeSecurityFlag({ ...row, internal: "x" } as typeof row)).toStrictEqual(shaped);
  });

  it.each(SECURITY_RULES)("titles %s", (rule) => {
    expect(shapeSecurityFlag({ ...row, rule }).ruleTitle).toBe(RULE_TITLES[rule]);
  });
});
