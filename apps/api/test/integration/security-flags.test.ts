// Integration: the security flags API and detector status (/admin/security/flags, /status). Flags hold IPs and
// emails, so who is refused matters as much as what is returned. Each test owns its projects.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import {
  profiles, projects, securityAlertDeliveries, securityDetectorRuns, securityEvents, securityFlags,
} from "../../src/db/schema/index.js";
import { logger } from "../../src/lib/logger.js";
import { invalidateSecurityConfig } from "../../src/lib/security-config.js";
import { detectProject } from "../../src/lib/security-detector.js";
import { RULES } from "../../src/lib/security-rules/registry.js";
import type { Rule } from "../../src/lib/security-rules/types.js";
import { mintSession } from "../../src/lib/tokens.js";

const HOUR = 3_600_000;
const T1 = new Date("2026-12-01T10:00:00Z");
const T2 = new Date("2026-12-02T10:00:00Z");
const T3 = new Date("2026-12-03T10:00:00Z");
const IP = "203.0.113.9";
const EMAIL = "flag-only@example.com";

type FlagRow = typeof securityFlags.$inferInsert;

describe("security flags API", () => {
  let projectId: string;
  let otherProjectId: string;
  let adminId: string;
  let admin: string;

  beforeEach(async () => {
    projectId = await createProject();
    otherProjectId = await createProject();
    adminId = (await createUser(projectId)).id;
    admin = await signToken(adminId, "visitor", false, false, false, true, projectId);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteProject(projectId);
    await deleteProject(otherProjectId);
  });

  const S = () => `${base(projectId)}/admin/security`;
  const list = (query = "", token = admin) => api("GET", `${S()}/flags${query}`, { token });
  const get = (id: string, token = admin) => api("GET", `${S()}/flags/${id}`, { token });
  const dismiss = (id: string, body?: unknown, token = admin) => api("POST", `${S()}/flags/${id}/dismiss`, { token, body });
  const patch = (id: string, body?: unknown, token = admin) => api("PATCH", `${S()}/flags/${id}`, { token, body });
  const status = (token = admin) => api("GET", `${S()}/status`, { token });

  const addFlag = async (over: Partial<FlagRow> = {}) => {
    const [row] = await getDb().insert(securityFlags).values({
      projectId, rule: "login_guessing_source", severity: "high", subjectType: "ip", subjectValue: IP,
      count: 12, peakCount: 15, evidence: { failures: 12, emails: [EMAIL] }, firstSeenAt: T1, lastSeenAt: T2, ...over,
    }).returning();
    return row!;
  };
  const stored = async (id: string) =>
    (await getDb().select().from(securityFlags).where(eq(securityFlags.id, id)))[0]!;
  const ids = (res: { body: any }) => res.body.data.map((f: any) => f.id);
  const setConfig = async (securityConfig: Record<string, unknown>) => {
    await getDb().update(projects).set({ securityConfig }).where(eq(projects.id, projectId));
    invalidateSecurityConfig(projectId);
  };

  describe("access", () => {
    const ROUTES: [string, (id: string) => [string, string, unknown?]][] = [
      ["GET /flags", () => ["GET", "/flags"]],
      ["GET /flags/:id", (id) => ["GET", `/flags/${id}`]],
      ["POST /flags/:id/dismiss", (id) => ["POST", `/flags/${id}/dismiss`, { note: "n" }]],
      ["PATCH /flags/:id", (id) => ["PATCH", `/flags/${id}`, { note: "n" }]],
      ["GET /status", () => ["GET", "/status"]],
    ];

    it.each(ROUTES)("%s: 401, 403 and 403 change nothing, a project admin gets 200", async (_name, route) => {
      const flag = await addFlag();
      const [method, path, body] = route(flag.id);
      const call = (token?: string) => api(method, `${S()}${path}`, { token, body });
      const member = await createUser(projectId);
      const steward = await signToken(member.id, "visitor", false, true, false, false, projectId);
      const readonlyOwner = await signToken(member.id, "visitor", false, false, true, false, projectId, true);
      const foreignAdmin = await signToken(member.id, "visitor", false, false, false, true, otherProjectId);

      const refused = [
        [await call(), 401, "auth/unauthorized"],
        [await call(foreignAdmin), 401, "auth/unauthorized"],
        [await call(member.token), 403, "roles/admin-only"],
        [await call(steward), 403, "roles/admin-only"],
        [await call(readonlyOwner), 403, "security/ledger-denied"],
      ] as const;
      for (const [res, code, slug] of refused) {
        expect(res.status).toBe(code);
        expect(res.body).toEqual({ error: expect.any(String), code: slug });
      }
      expect(await stored(flag.id)).toEqual(flag);

      expect((await call(admin)).status).toBe(200);
    });

    it("answers 404 for another project's flag, as for a missing one, and leaves it unchanged", async () => {
      const foreign = await addFlag({ projectId: otherProjectId });
      for (const id of [foreign.id, randomUUID()]) {
        for (const res of [await get(id), await dismiss(id, { note: "n" }), await patch(id, { note: "n" })]) {
          expect(res.status).toBe(404);
          expect(res.body).toEqual({ error: "Flag not found", code: "security/flag-not-found" });
        }
      }
      expect(await stored(foreign.id)).toEqual(foreign);
    });

    it("answers 404, not 409, for another project's dismissed flag", async () => {
      const foreign = await addFlag({ projectId: otherProjectId, status: "dismissed" });
      expect((await dismiss(foreign.id, {})).status).toBe(404);
    });

    it.each(["x", "123", "status"])("answers 400 for the id %s", async (id) => {
      for (const res of [await get(id), await dismiss(id, {}), await patch(id, { note: "n" })]) {
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: "security/invalid-filter", field: "id" });
      }
    });
  });

  describe("listing", () => {
    it("lists this project's flags of every status, most recently seen first", async () => {
      await addFlag({ projectId: otherProjectId, lastSeenAt: T3 });
      const a = await addFlag({ lastSeenAt: T1, status: "expired" });
      const b = await addFlag({ lastSeenAt: T3, status: "dismissed" });
      const c = await addFlag({ lastSeenAt: T2 });

      const res = await list();
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual([b.id, c.id, a.id]);
      expect(res.body.pagination).toEqual({ page: 1, pageSize: 20, totalPages: 1, totalItems: 3, hasMore: false });
      expect(res.body.data[1]).toEqual({
        id: c.id, source: "ledger", rule: "login_guessing_source", ruleTitle: "Password guessing", severity: "high",
        status: "open", subjectType: "ip", subjectValue: IP, count: 12, peakCount: 15,
        evidence: { failures: 12, emails: [EMAIL] }, firstSeenAt: T1.toISOString(), lastSeenAt: T2.toISOString(),
        alerted: false, alertSeverity: null, dismissedById: null, dismissedAt: null, suppressUntil: null, note: null,
        createdAt: c.createdAt.toISOString(), updatedAt: c.updatedAt.toISOString(),
      });
      expect((await get(c.id)).body).toEqual(res.body.data[1]);
    });

    it("paginates, breaking ties by id", async () => {
      const rows = [];
      for (let i = 0; i < 5; i++) rows.push(await addFlag({ subjectValue: `203.0.113.${i}` }));
      const expected = rows.map((r) => r.id).sort().reverse();

      const pages = [await list("?limit=2"), await list("?limit=2&page=2"), await list("?limit=2&page=3")];
      expect(pages.flatMap(ids)).toEqual(expected);
      expect(pages[1]!.body.pagination).toEqual({ page: 2, pageSize: 2, totalPages: 3, totalItems: 5, hasMore: true });
    });

    it("narrows by each filter, and combines them", async () => {
      const a = await addFlag({ lastSeenAt: T3 });
      const b = await addFlag({ lastSeenAt: T2, status: "dismissed", severity: "medium", rule: "login_guessing_target", subjectType: "email", subjectValue: EMAIL });
      const c = await addFlag({ lastSeenAt: T1, status: "expired", severity: "low", rule: "dormant_burst", subjectType: "profile", subjectValue: adminId });

      const cases: [string, string[]][] = [
        ["status=open", [a.id]], ["status=dismissed", [b.id]], ["status=expired", [c.id]],
        ["severity=medium", [b.id]], ["rule=dormant_burst", [c.id]], ["subjectType=email", [b.id]],
        [`subjectValue=%20${encodeURIComponent(EMAIL)}%20`, [b.id]], ["subjectValue=flag-only", []],
        [`since=${T2.toISOString()}`, [a.id, b.id]], [`until=${T2.toISOString()}`, [c.id]],
        [`since=${T2.toISOString()}&until=${T3.toISOString()}`, [b.id]],
        [`since=${T2.toISOString()}&severity=high&subjectValue=${IP}`, [a.id]], ["status=open&severity=low", []],
      ];
      for (const [query, expected] of cases) {
        const res = await list(`?${query}`);
        expect(ids(res), query).toEqual(expected);
        expect(res.body.pagination.totalItems, query).toBe(expected.length);
      }
    });

    it.each([
      "status=closed", "severity=critical", "rule=nonsense", "subjectType=user", "subjectValue=a%00b",
      `subjectValue=${"a".repeat(321)}`, "since=yesterday", "until=0000-01-01T00:00:00Z", "Status=open", "projectId=x",
    ])("answers 400 for ?%s", async (query) => {
      const res = await list(`?${query}`);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "security/invalid-filter", field: query.split("=")[0] });
    });
  });

  describe("dismissing", () => {
    it("closes the flag for 24 hours, names who did it, and logs no subject", async () => {
      const flag = await addFlag();
      const info = vi.spyOn(logger, "info");
      const before = Date.now();
      const res = await dismiss(flag.id, { note: "  our office\n" });
      const after = Date.now();

      expect(res.status).toBe(200);
      const row = await stored(flag.id);
      expect(row).toEqual({
        ...flag, status: "dismissed", dismissedById: adminId, dismissedAt: expect.any(Date),
        suppressUntil: new Date(row.dismissedAt!.getTime() + 24 * HOUR), note: "our office", updatedAt: row.dismissedAt,
      });
      expect(row.dismissedAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(row.dismissedAt!.getTime()).toBeLessThanOrEqual(after);
      expect(res.body).toMatchObject({
        id: flag.id, status: "dismissed", dismissedById: adminId, dismissedAt: row.dismissedAt!.toISOString(),
        suppressUntil: row.suppressUntil!.toISOString(), note: "our office",
      });
      expect((await get(flag.id)).body).toEqual(res.body);

      const lines = info.mock.calls.map((call) => call.filter((arg) => arg !== undefined));
      expect(lines).toContainEqual(["security flag dismissed"]);
      for (const secret of [IP, EMAIL, "our office"]) expect(JSON.stringify(lines)).not.toContain(secret);
    });

    it("keeps an earlier note when none is sent, with or without a body", async () => {
      for (const body of [{}, undefined]) {
        const flag = await addFlag({ note: "earlier" });
        const res = await dismiss(flag.id, body);
        expect(res.status).toBe(200);
        expect(res.body.note).toBe("earlier");
      }
    });

    it.each(["dismissed", "expired"] as const)("answers 409 for a flag that is %s, changing nothing", async (state) => {
      const flag = await addFlag({ status: state });
      const res = await dismiss(flag.id, { note: "n" });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("security/flag-not-open");
      expect(await stored(flag.id)).toEqual(flag);
    });

    it("lets one of two simultaneous dismissals through", async () => {
      const flag = await addFlag();
      const results = await Promise.all([dismiss(flag.id, { note: "a" }), dismiss(flag.id, { note: "b" })]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = results.find((r) => r.status === 200)!;
      expect((await stored(flag.id)).note).toBe(winner.body.note);
    });

    it("suppresses the rule for that subject until the 24 hours are over, then a new flag is raised", async () => {
      const signups = (at: Date) => getDb().insert(securityEvents).values(Array.from({ length: 5 }, (_, i) => ({
        projectId, eventType: "signup" as const, outcome: "success" as const, service: "api" as const,
        ip: IP, identifier: `new${i}@example.com`, occurredAt: new Date(at.getTime() - 60_000),
      })));
      const flags = () => getDb().select().from(securityFlags).where(eq(securityFlags.projectId, projectId));

      const start = new Date();
      await signups(start);
      expect(await detectProject(projectId, start)).toMatchObject({ flagsRaised: 1 });
      const [flag] = await flags();
      const until = new Date((await dismiss(flag!.id, {})).body.suppressUntil).getTime();

      const during = new Date(until - 60_000);
      await signups(during);
      expect(await detectProject(projectId, during)).toMatchObject({ flagsRaised: 0, rulesFailed: 0 });
      expect(await flags()).toHaveLength(1);

      expect(await detectProject(projectId, new Date(until + 60_000))).toMatchObject({ flagsRaised: 1 });
      const all = await flags();
      expect(all.map((f) => f.status).sort()).toEqual(["dismissed", "open"]);
      expect(all.find((f) => f.id === flag!.id)!.status).toBe("dismissed");
    });
  });

  describe("notes", () => {
    it.each(["open", "dismissed", "expired"] as const)("sets, replaces and clears the note of a flag that is %s", async (state) => {
      const flag = await addFlag({ status: state });
      for (const note of ["first", "second", null]) {
        const res = await patch(flag.id, { note });
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ id: flag.id, status: state, note });
        const row = await stored(flag.id);
        expect(row).toEqual({ ...flag, note, updatedAt: expect.any(Date) });
        expect(row.updatedAt.getTime()).toBeGreaterThan(flag.updatedAt.getTime());
      }
    });

    it("refuses a bad body on dismiss and update, changing nothing", async () => {
      const flag = await addFlag();
      const bad = [{ note: "a".repeat(2001) }, { note: "a\u0000b" }, { note: "a\u001bb" }, { note: 5 }, { note: "n", status: "expired" }, []];
      for (const body of bad) {
        for (const res of [await dismiss(flag.id, body), await patch(flag.id, body)]) {
          expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
          expect(res.body.code).toBe("security/invalid-body");
        }
      }
      expect((await patch(flag.id, {})).body).toMatchObject({ code: "security/invalid-body", field: "note" });
      expect((await patch(flag.id)).status).toBe(400);
      expect(await stored(flag.id)).toEqual(flag);
    });

    it("refuses malformed JSON on dismiss instead of dropping the note", async () => {
      const flag = await addFlag();
      const { createApp } = await import("../../src/app.js");
      const res = await createApp().request(`${S()}/flags/${flag.id}/dismiss`, {
        method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: '{"note": "x',
      });
      expect(res.status).toBe(400);
      expect(await stored(flag.id)).toEqual(flag);
    });
  });

  describe("status", () => {
    const failing: Rule = { key: "token_replay", source: "ledger", run: async () => { throw new Error(`secret ${IP}`); } };

    it("answers nulls and zeros for a project that was never checked", async () => {
      const res = await status();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        lastStartedAt: null, lastFinishedAt: null, lastError: null, rulesRun: 0, rulesFailed: 0, rowsCapped: 0, running: false,
        rules: expect.any(Array), alerts: { configured: false, lastDelivery: null },
        ledger: { recentRowsWithoutIp: 0, recentRowsWithPrivateIp: 0 },
      });
    });

    it("lists every rule, and why one is off or can't run", async () => {
      await setConfig({ rules: { token_replay: { enabled: false } } });
      const { rules } = (await status()).body;
      expect(rules.map((r: any) => r.rule)).toEqual(RULES.map((r) => r.key));
      expect(rules).toContainEqual({ rule: "token_replay", title: "Session token used twice", state: "off", reason: "disabled" });
      expect(rules).toContainEqual({ rule: "dormant_burst", title: "Dormant account suddenly busy", state: "unavailable", reason: "ledger-too-young" });
      expect(rules).toContainEqual({ rule: "signup_flood_ip", title: "Sign-up flood from one address", state: "on" });
    });

    it("reports a clean run", async () => {
      const now = new Date();
      await detectProject(projectId, now);
      expect((await status()).body).toMatchObject({
        lastStartedAt: now.toISOString(), lastFinishedAt: expect.any(String), lastError: null,
        rulesRun: RULES.length, rulesFailed: 0, rowsCapped: 0, running: false,
      });
    });

    it("reports a failed rule by name only", async () => {
      await detectProject(projectId, new Date(), () => [failing]);
      const { body } = await status();
      expect(body).toMatchObject({ lastError: "1 rule failed: token_replay", rulesRun: 1, rulesFailed: 1 });
      expect(JSON.stringify(body)).not.toContain(IP);
    });

    it("is running while an unexpired lease is held, and never names its owner", async () => {
      const lease = async (ms: number) => {
        const row = { leaseOwner: "lease-owner-value", leaseExpiresAt: new Date(Date.now() + ms), lastStartedAt: T1 };
        await getDb().insert(securityDetectorRuns).values({ projectId, ...row })
          .onConflictDoUpdate({ target: securityDetectorRuns.projectId, set: row });
        return (await status()).body;
      };
      const held = await lease(60_000);
      expect(held).toMatchObject({ running: true, lastStartedAt: T1.toISOString(), lastFinishedAt: null });
      expect(JSON.stringify(held)).not.toMatch(/lease/i);
      expect((await lease(-1000)).running).toBe(false);
    });

    it("reports whether alerts are configured and how the last one went, without the target", async () => {
      await setConfig({ alert: { format: "generic", url: "https://alerts.example.com/PATHCRED", secret: "SECRETVAL", token: "TOKENVAL" } });
      const delivery = { projectId, severity: "high" as const, format: "generic" as const, flagCount: 1 };
      await getDb().insert(securityAlertDeliveries).values([
        { ...delivery, rule: "token_replay", status: "sent", attempts: 1, createdAt: T1, sentAt: T1 },
        { ...delivery, rule: "signup_flood_ip", status: "failed", attempts: 3, lastError: "http 5xx", createdAt: T2 },
        { ...delivery, projectId: otherProjectId, rule: "scraper_reads", status: "sent", attempts: 1, createdAt: T3, sentAt: T3 },
      ]);
      const flag = await addFlag();

      const res = await status();
      expect(res.body.alerts).toEqual({
        configured: true,
        lastDelivery: { rule: "signup_flood_ip", status: "failed", attempts: 3, lastError: "http 5xx", createdAt: T2.toISOString(), sentAt: null },
      });
      for (const r of [res, await list(), await get(flag.id), await patch(flag.id, { note: "n" }), await dismiss(flag.id, {})]) {
        expect(r.status).toBe(200);
        expect(JSON.stringify(r.body)).not.toMatch(/alerts\.example\.com|PATHCRED|SECRETVAL|TOKENVAL/);
      }
    });

    it("counts the last day's events with no address and with one that can't be a subject", async () => {
      const event = { projectId, eventType: "login" as const, outcome: "success" as const, service: "api" as const };
      const recent = new Date(Date.now() - HOUR);
      const old = new Date(Date.now() - 25 * HOUR);
      await getDb().insert(securityEvents).values([
        ...[null, null, "10.0.0.5", "::ffff:192.168.1.1", "fe80::1", IP, "2001:db8::1"].map((ip) => ({ ...event, ip, occurredAt: recent })),
        ...[null, "10.0.0.5"].map((ip) => ({ ...event, ip, occurredAt: old })),
        ...[null, "10.0.0.5"].map((ip) => ({ ...event, projectId: otherProjectId, ip, occurredAt: recent })),
      ]);
      expect((await status()).body.ledger).toEqual({ recentRowsWithoutIp: 2, recentRowsWithPrivateIp: 3 });
    });
  });

  it("shows nothing of a flag in what members can read about the flagged account", async () => {
    const flagged = await createUser(projectId);
    const other = await createUser(projectId);
    const flag = await addFlag({
      rule: "takeover_hint", subjectType: "profile", subjectValue: flagged.id, note: "note-text", evidence: { ips: [IP], emails: [EMAIL] },
    });
    expect(JSON.stringify((await get(flag.id)).body)).toContain(IP); // the flag does hold them

    const session = await mintSession(projectId, flagged.id, "visitor");
    const [profile] = await getDb().select({ username: profiles.username }).from(profiles).where(eq(profiles.id, flagged.id));
    const reads = [
      await api("GET", `${base(projectId)}/users/${flagged.id}`, { token: other.token }),
      await api("GET", `${base(projectId)}/users/${flagged.id}`, { token: flagged.token }),
      await api("GET", `${base(projectId)}/users/by-username?username=${profile!.username}`, { token: other.token }),
      await api("POST", `${base(projectId)}/auth/request-new-access-token`, { body: { refreshToken: session.refreshToken } }),
    ];
    for (const res of reads) {
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      for (const value of [IP, EMAIL, flag.id, "note-text", "takeover_hint"]) expect(text).not.toContain(value);
      expect(text).not.toMatch(/flag|severity|evidence|suppressUntil/i);
    }
  });
});
