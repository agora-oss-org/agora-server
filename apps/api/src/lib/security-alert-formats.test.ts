import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RULE_TITLES, SECURITY_RULES } from "@agora-server/contract";
import {
  alertText, buildAlertRequest, headerValue, type AlertFlag, type AlertTarget, type SecurityAlert,
} from "./security-alert-formats.js";

const PROJECT = "11111111-1111-1111-1111-111111111111";
const SENT_AT = new Date("2026-12-10T12:00:00Z");
const target: AlertTarget = { url: "https://alerts.example/hook", secret: "SECRETVAL", token: "TOKENVAL" };

const flag = (i: number, over: Partial<AlertFlag> = {}): AlertFlag => ({
  id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`, subjectType: "ip", subjectValue: `203.0.113.${i}`,
  count: 10 + i, firstSeenAt: new Date("2026-12-10T11:00:00Z"), lastSeenAt: new Date("2026-12-10T11:58:00Z"), ...over,
});
const alert = (flags: AlertFlag[], over: Partial<SecurityAlert> = {}): SecurityAlert => ({
  projectId: PROJECT, rule: "login_guessing_source", severity: "high", flagCount: flags.length, flags, sentAt: SENT_AT, ...over,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => flag(i + 1));

describe("RULE_TITLES", () => {
  it("names every rule in plain ASCII, so a title is safe in a header", () => {
    expect(Object.keys(RULE_TITLES).sort()).toEqual([...SECURITY_RULES].sort());
    for (const title of Object.values(RULE_TITLES)) expect(title).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe("alertText", () => {
  it("names the subject of a single flag", () => {
    const { headline, lines } = alertText(alert([flag(7)]));
    expect(headline).toBe("Password guessing: 1 new flag (high)");
    expect(lines).toEqual(["IP 203.0.113.7: count 17, first seen 2026-12-10T11:00:00.000Z, last seen 2026-12-10T11:58:00.000Z"]);
  });

  it("gives the count for several, one line each", () => {
    const { headline, lines } = alertText(alert(many(12)));
    expect(headline).toBe("Password guessing: 12 new flags (high)");
    expect(lines).toHaveLength(12);
  });

  it("lists at most 20 and says how many more there are", () => {
    const { headline, lines } = alertText(alert(many(25), { flagCount: 200 }));
    expect(headline).toBe("Password guessing: 200 new flags (high)");
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toBe("... and 180 more");
  });

  it("keeps each flag on one line of bounded length, whatever its subject holds", () => {
    const forged = flag(1, { subjectType: "email", subjectValue: `a@x.example\r\nIP 203.0.113.99\u2028\u202e${"z".repeat(500)}` });
    const { lines } = alertText(alert([forged]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/[\r\n\u2028\u202e]/);
    expect(lines[0]!.length).toBeLessThan(330);
  });
});

describe("buildAlertRequest generic", () => {
  it("sends the documented payload, signed over timestamp and body", () => {
    const req = buildAlertRequest("generic", alert(many(25), { flagCount: 30 }), target);
    expect(req.url).toBe(target.url);
    const body = JSON.parse(req.body);
    expect(body).toMatchObject({
      type: "security.alert", projectId: PROJECT, rule: "login_guessing_source", ruleTitle: "Password guessing",
      severity: "high", flagCount: 30, moreFlags: 10, sentAt: SENT_AT.toISOString(),
    });
    expect(body.flags).toHaveLength(20);
    expect(Object.keys(body).sort()).toEqual(
      ["flagCount", "flags", "moreFlags", "projectId", "rule", "ruleTitle", "sentAt", "severity", "type"]);
    expect(body.flags[0]).toEqual({
      id: flag(1).id, subjectType: "ip", subjectValue: "203.0.113.1", count: 11,
      firstSeenAt: "2026-12-10T11:00:00.000Z", lastSeenAt: "2026-12-10T11:58:00.000Z",
    });
    expect(Object.keys(req.headers).sort()).toEqual(["content-type", "x-signature", "x-timestamp"]);
    expect(req.headers["x-timestamp"]).toBe(String(SENT_AT.getTime()));
    const signed = (secret: string) =>
      createHmac("sha256", secret).update(`${req.headers["x-timestamp"]}.${req.body}`).digest("hex");
    expect(req.headers["x-signature"]).toBe(signed("SECRETVAL"));
    expect(req.headers["x-signature"]).not.toBe(signed("another"));
  });

  it("copies only the listed flag fields", () => {
    const extra = { ...flag(1), evidence: { emails: ["EVIDENCE"] }, note: "NOTE" };
    const { body } = buildAlertRequest("generic", alert([extra]), target);
    expect(body).not.toMatch(/evidence|note/i);
  });

  it("refuses to send unsigned", () => {
    expect(() => buildAlertRequest("generic", alert([flag(1)]), { ...target, secret: null })).toThrow();
  });
});

describe("buildAlertRequest slack", () => {
  it("sends JSON text with formatting and automatic links off", () => {
    const req = buildAlertRequest("slack", alert(many(2)), target);
    expect(req.url).toBe(target.url);
    expect(req.headers).toEqual({ "content-type": "application/json" });
    const body = JSON.parse(req.body);
    expect(Object.keys(body).sort()).toEqual(["mrkdwn", "parse", "text"]);
    expect(body.mrkdwn).toBe(false); // else *, _, ~ and ` in a subject restyle its line
    expect(body.parse).toBe("none");
    expect(body.text.split("\n")).toHaveLength(3);
    expect(body.text).toContain("Password guessing: 2 new flags (high)");
  });

  it("escapes control characters, so a subject cannot add a link or a mention", () => {
    const crafted = flag(1, { subjectType: "email", subjectValue: "<!channel>&<https://evil.example|x>@y.example" });
    const { text } = JSON.parse(buildAlertRequest("slack", alert([crafted]), target).body);
    expect(text).toContain("&lt;!channel&gt;&amp;&lt;https://evil.example|x&gt;@y.example");
    expect(text).not.toMatch(/[<>]/);
  });
});

describe("buildAlertRequest ntfy", () => {
  it("sends plain text with a title and priority, the subject in the body only", () => {
    const req = buildAlertRequest("ntfy", alert([flag(7)]), target);
    expect(req.url).toBe(target.url);
    expect(req.headers).toEqual({
      "content-type": "text/plain; charset=utf-8", title: "Password guessing: 1 new flag (high)",
      priority: "high", authorization: "Bearer TOKENVAL",
    });
    expect(req.body).toContain("203.0.113.7");
  });

  it("uses the default priority for medium, and no authorization without a token", () => {
    const { headers } = buildAlertRequest("ntfy", alert([flag(7)], { severity: "medium" }), { ...target, token: null });
    expect(headers.priority).toBe("default");
    expect(headers).not.toHaveProperty("authorization");
  });

  it("keeps the body within ntfy's 4,096 bytes and still counts what it left out", () => {
    const wide = many(20).map((f) => ({ ...f, subjectType: "email" as const, subjectValue: "é".repeat(300) }));
    const { body } = buildAlertRequest("ntfy", alert(wide, { flagCount: 50 }), target);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096);
    const lines = body.split("\n");
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.at(-1)).toBe(`... and ${50 - (lines.length - 1)} more`);
  });
});

describe("every format", () => {
  it.each(["generic", "slack", "ntfy"] as const)("%s keeps the secret and token out of the body", (format) => {
    expect(buildAlertRequest(format, alert(many(3)), target).body).not.toMatch(/SECRETVAL|TOKENVAL/);
  });

  it.each(["generic", "slack", "ntfy"] as const)("%s marks a test plainly", (format) => {
    expect(buildAlertRequest(format, alert([flag(7)], { test: true }), target).body).toContain("TEST — no action needed");
  });
});

describe("headerValue", () => {
  it("is one line of printable ASCII", () => {
    expect(headerValue("a\r\nX-Injected: 1\u0000 é — b")).toBe("a X-Injected: 1 b");
  });
});
