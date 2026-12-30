// Integration: security alerts (lib/security-alerts) and POST /admin/security/alerts/test. Alerts go to a
// real HTTP server on 127.0.0.1, with private targets allowed for the test. Nothing leaves the machine.
import { randomUUID, createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlagSeverity, SecurityRuleKey } from "@agora-server/contract";
import { api, base, createProject, createUser, deleteProject, signToken } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { projects, securityAlertDeliveries, securityEvents, securityFlags } from "../../src/db/schema/index.js";
import { env } from "../../src/lib/env.js";
import { logger } from "../../src/lib/logger.js";
import { sendAlertsForProject } from "../../src/lib/security-alerts.js";
import { invalidateSecurityConfig } from "../../src/lib/security-config.js";
import { detectProject } from "../../src/lib/security-detector.js";

const MINUTE = 60_000;
const NOW = new Date("2026-12-10T12:00:00Z");
const after = (ms: number) => new Date(NOW.getTime() + ms);

type Captured = { path: string; headers: IncomingHttpHeaders; body: string };
let server: Server;
let origin: string;
let captured: Captured[] = [];
let answer: { status: number; headers?: Record<string, string>; delayMs?: number } = { status: 200 };

describe("security alerts", () => {
  const allowPrivate = env.SECURITY_ALERT_ALLOW_PRIVATE_TARGETS;
  let projectId: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        captured.push({ path: req.url!, headers: req.headers, body });
        setTimeout(() => res.writeHead(answer.status, answer.headers).end("RESPONSE-TEXT"), answer.delayMs ?? 0);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));

  beforeEach(async () => {
    captured = [];
    answer = { status: 200 };
    env.SECURITY_ALERT_ALLOW_PRIVATE_TARGETS = true;
    projectId = await createProject();
  });
  afterEach(async () => {
    env.SECURITY_ALERT_ALLOW_PRIVATE_TARGETS = allowPrivate;
    vi.restoreAllMocks();
    await deleteProject(projectId);
  });

  const configure = async (alert: Record<string, unknown> | null, project = projectId) => {
    await getDb().update(projects).set({ securityConfig: alert ? { alert } : {} }).where(eq(projects.id, project));
    invalidateSecurityConfig(project);
  };
  const generic = () => ({ format: "generic", url: `${origin}/hook`, secret: "SECRETVAL" });
  const seed = (n: number, over: Partial<typeof securityFlags.$inferInsert> = {}) =>
    getDb().insert(securityFlags).values(Array.from({ length: n }, () => ({
      projectId, rule: "login_guessing_source" as SecurityRuleKey, severity: "high" as FlagSeverity,
      subjectType: "email" as const, subjectValue: `${randomUUID()}@example.com`, count: 10, peakCount: 10,
      evidence: { emails: ["EVIDENCE-MARK"] }, note: "NOTE-MARK", firstSeenAt: NOW, lastSeenAt: NOW, ...over,
    }))).returning();
  const flags = (project = projectId) =>
    getDb().select().from(securityFlags).where(eq(securityFlags.projectId, project)).orderBy(asc(securityFlags.id));
  const deliveries = (project = projectId) =>
    getDb().select().from(securityAlertDeliveries).where(eq(securityAlertDeliveries.projectId, project))
      .orderBy(asc(securityAlertDeliveries.createdAt));
  const run = (ms = 0) => sendAlertsForProject(projectId, after(ms));
  const payloads = () => captured.map((c) => JSON.parse(c.body));

  describe("what is alerted", () => {
    it("sends one alert per rule for 200 flags, signed, without evidence or notes", async () => {
      await configure(generic());
      await seed(200);
      await seed(3, { rule: "scraper_reads", severity: "medium" });
      await run();

      expect(captured).toHaveLength(2);
      const guessing = captured.find((c) => JSON.parse(c.body).rule === "login_guessing_source")!;
      expect(JSON.parse(guessing.body)).toMatchObject({
        type: "security.alert", projectId, severity: "high", flagCount: 200, moreFlags: 180,
      });
      expect(JSON.parse(guessing.body).flags).toHaveLength(20);
      expect(guessing.headers["x-signature"]).toBe(
        createHmac("sha256", "SECRETVAL").update(`${guessing.headers["x-timestamp"]}.${guessing.body}`).digest("hex"));
      for (const { headers, body } of captured) {
        expect(JSON.stringify(headers) + body).not.toMatch(/evidence|NOTE-MARK|SECRETVAL/i);
      }

      for (const f of await flags()) expect(f.alertSeverity).toBe(f.severity);
      const rows = await deliveries();
      expect(rows).toHaveLength(2);
      const row = rows.find((d) => d.rule === "login_guessing_source")!;
      expect(row).toMatchObject({ status: "sent", attempts: 1, lastError: null, flagCount: 200, severity: "high", format: "generic" });
      expect(row.flagIds).toHaveLength(200);
      expect(row.sentAt).not.toBeNull();
    });

    it("takes the severity of the most severe flag, and lists that one first", async () => {
      await configure(generic());
      await seed(2, { severity: "medium" });
      const [high] = await seed(1, { severity: "high" });
      await run();
      expect(payloads()).toEqual([expect.objectContaining({ severity: "high", flagCount: 3 })]);
      expect(payloads()[0].flags[0].id).toBe(high!.id);
    });

    it("never alerts for low, dismissed or expired flags", async () => {
      await configure(generic());
      await seed(2, { severity: "low" });
      await seed(1, { status: "dismissed" });
      await seed(1, { status: "expired" });
      await run();
      expect(captured).toEqual([]);
      expect(await deliveries()).toEqual([]);
      for (const f of await flags()) expect(f.alertSeverity).toBeNull();
    });

    it("does not alert again for a changed count, and alerts once more for a raised severity", async () => {
      await configure(generic());
      await seed(1, { severity: "medium" });
      await run();
      await getDb().update(securityFlags).set({ count: 99, peakCount: 99, lastSeenAt: after(40 * MINUTE) })
        .where(eq(securityFlags.projectId, projectId));
      await run(40 * MINUTE);
      expect(captured).toHaveLength(1);

      await getDb().update(securityFlags).set({ severity: "high" }).where(eq(securityFlags.projectId, projectId));
      await run(80 * MINUTE);
      await run(120 * MINUTE);
      expect(payloads().map((p) => p.severity)).toEqual(["medium", "high"]);
      expect((await flags())[0]!.alertSeverity).toBe("high");
    });

    it("holds a rule during its cooldown, then reports what accumulated", async () => {
      await configure(generic());
      await seed(1);
      await run();
      await seed(2);
      await run(10 * MINUTE);
      await seed(3);
      await seed(1, { rule: "token_replay", subjectType: "profile", subjectValue: randomUUID() });
      await run(29 * MINUTE);
      expect(payloads().map((p) => [p.rule, p.flagCount])).toEqual([["login_guessing_source", 1], ["token_replay", 1]]);
      expect((await flags()).filter((f) => f.alertSeverity === null)).toHaveLength(5);

      await run(31 * MINUTE);
      expect(payloads().slice(2).map((p) => [p.rule, p.flagCount])).toEqual([["login_guessing_source", 5]]);
      expect((await flags()).filter((f) => f.alertSeverity === null)).toEqual([]);
    });

    it("does nothing without a target, and sends once one is configured", async () => {
      await seed(1);
      for (const alert of [null, { format: "generic", url: `${origin}/hook` }]) {
        await configure(alert);
        await run();
      }
      expect(captured).toEqual([]);
      expect(await deliveries()).toEqual([]);
      expect((await flags())[0]!.alertSeverity).toBeNull();

      await configure(generic());
      await run(2 * MINUTE);
      expect(captured).toHaveLength(1);
    });

    it("never includes another project's flags", async () => {
      const other = await createProject();
      try {
        await configure(generic());
        await configure(generic(), other);
        await seed(1);
        await seed(4, { projectId: other });
        await run();
        expect(payloads()).toEqual([expect.objectContaining({ projectId, flagCount: 1 })]);
        for (const f of await flags(other)) expect(f.alertSeverity).toBeNull();
        expect(await deliveries(other)).toEqual([]);
      } finally {
        await deleteProject(other);
      }
    });

    it("is reached by a detection run", async () => {
      await configure(generic());
      await getDb().insert(securityEvents).values(Array.from({ length: 5 }, (_, i) => ({
        projectId, eventType: "signup" as const, outcome: "success" as const, service: "api" as const,
        ip: "203.0.113.9", identifier: `new${i}@example.com`, occurredAt: after(-MINUTE),
      })));
      await detectProject(projectId, NOW);
      expect(payloads()).toEqual([expect.objectContaining({ rule: "signup_flood_ip", flagCount: 1 })]);
    });
  });

  describe("formats", () => {
    it("posts Slack's JSON", async () => {
      await configure({ format: "slack", url: `${origin}/services/T/B/x` });
      const [f] = await seed(1);
      await run();
      expect(captured[0]!.path).toBe("/services/T/B/x");
      expect(JSON.parse(captured[0]!.body).text).toContain(f!.subjectValue);
    });

    it("posts ntfy's text with its headers", async () => {
      await configure({ format: "ntfy", url: `${origin}/topic`, token: "TOKENVAL" });
      const [f] = await seed(1);
      await run();
      expect(captured[0]!.headers).toMatchObject({
        title: "Password guessing: 1 new flag (high)", priority: "high", authorization: "Bearer TOKENVAL",
      });
      expect(captured[0]!.body).toContain(f!.subjectValue);
      expect(captured[0]!.body).not.toContain("TOKENVAL");
    });
  });

  describe("concurrent runs", () => {
    it("send exactly one alert per rule", async () => {
      await configure(generic());
      answer = { status: 200, delayMs: 50 };
      await seed(30);
      await seed(5, { rule: "scraper_reads", severity: "medium" });
      await Promise.all(Array.from({ length: 6 }, (_, i) => run(i)));
      expect(payloads().map((p) => [p.rule, p.flagCount]).sort()).toEqual([["login_guessing_source", 30], ["scraper_reads", 5]]);
      expect((await deliveries()).map((d) => [d.status, d.attempts])).toEqual([["sent", 1], ["sent", 1]]);
    });

    it("wait for a claim in progress before checking the cooldown", async () => {
      await configure(generic());
      await seed(1);
      let running!: Promise<void>;
      // Another run's claim: it holds the project's lock and commits its delivery only at the end.
      await getDb().transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`security-alerts:${projectId}`}, 0))`);
        running = run();
        await new Promise((resolve) => setTimeout(resolve, 150));
        await tx.insert(securityAlertDeliveries).values({
          projectId, rule: "login_guessing_source", severity: "high", format: "generic", status: "sent",
          attempts: 1, flagCount: 1, createdAt: NOW, updatedAt: NOW,
        });
      });
      await running;
      expect(captured).toEqual([]);
      expect((await flags())[0]!.alertSeverity).toBeNull();
    });

    it("retry a failed delivery once between them", async () => {
      await configure(generic());
      await seed(1);
      answer = { status: 500 };
      await run();
      answer = { status: 200, delayMs: 50 };
      await Promise.all(Array.from({ length: 6 }, () => run(2 * MINUTE)));
      expect(captured).toHaveLength(2);
      expect((await deliveries()).map((d) => [d.status, d.attempts])).toEqual([["sent", 2]]);
    });
  });

  describe("failures", () => {
    it("records a 500 without its text, and succeeds on the next run", async () => {
      const lines = (["error", "info", "debug"] as const).map((level) => vi.spyOn(logger, level));
      await configure(generic());
      const [f] = await seed(1);
      answer = { status: 500 };
      await run();
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", attempts: 1, lastError: "http 5xx", sentAt: null })]);
      expect((await flags())[0]!.alertSeverity).toBe("high");

      await run(30_000); // too soon
      expect(captured).toHaveLength(1);

      answer = { status: 200 };
      await run(2 * MINUTE);
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "sent", attempts: 2, lastError: null })]);
      expect(payloads()[1].flags[0].id).toBe(f!.id);
      const [error, info, debug] = lines.map((spy) => JSON.stringify(spy.mock.calls));
      expect(error).toContain("sending a security alert failed");
      for (const text of [error, info]) expect(text).not.toContain(projectId);
      for (const text of [error, info, debug]) {
        for (const secret of ["SECRETVAL", origin, f!.subjectValue, "RESPONSE-TEXT"]) expect(text).not.toContain(secret);
      }
    });

    it("stops after 5 attempts and never alerts those flags again", async () => {
      await configure(generic());
      await seed(1);
      answer = { status: 404 };
      for (let i = 0; i < 8; i += 1) await run(i * 2 * MINUTE);
      await run(120 * MINUTE);
      expect(captured).toHaveLength(5);
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", attempts: 5, lastError: "http 4xx" })]);
      expect((await flags())[0]!.alertSeverity).toBe("high");
    });

    it("does not follow a redirect", async () => {
      await configure(generic());
      await seed(1);
      answer = { status: 307, headers: { location: `${origin}/internal` } };
      await run();
      expect(captured.map((c) => c.path)).toEqual(["/hook"]);
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", lastError: "redirect not followed" })]);
    });

    it("gives up on a target that doesn't answer in time", async () => {
      await configure(generic());
      await seed(1);
      answer = { status: 200, delayMs: 7000 };
      await run();
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", attempts: 1, lastError: "timed out" })]);
    });

    it("records a refused connection", async () => {
      await configure({ ...generic(), url: "http://127.0.0.1:1/hook" });
      await seed(1);
      await run();
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", lastError: "connection failed" })]);
    });

    it("refuses a stored private target once the switch is off", async () => {
      env.SECURITY_ALERT_ALLOW_PRIVATE_TARGETS = false;
      await configure(generic());
      await seed(1);
      await run();
      expect(captured).toEqual([]);
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", attempts: 1, lastError: "target refused" })]);
    });

    it("refuses a stored URL with credentials in it, which only the target check does", async () => {
      await configure({ ...generic(), url: `${origin.replace("://", "://user:pass@")}/hook` });
      await seed(1);
      await run();
      expect(captured).toEqual([]);
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", lastError: "target refused" })]);
    });

    describe("a delivery left pending by a run that died", () => {
      const strand = async (attempts: number, updatedAt: Date) => {
        await configure(generic());
        const [f] = await seed(1, { alertSeverity: "high" });
        await getDb().insert(securityAlertDeliveries).values({
          projectId, rule: "login_guessing_source", severity: "high", format: "generic", status: "pending",
          attempts, flagCount: 1, flagIds: [f!.id], createdAt: after(-10 * MINUTE), updatedAt,
        });
      };

      it.each([[0, 0], [1, -2 * MINUTE]])("is sent by the next run after %i attempts", async (attempts, age) => {
        await strand(attempts, after(age));
        await run();
        expect(captured).toHaveLength(1);
        expect(await deliveries()).toEqual([expect.objectContaining({ status: "sent", attempts: attempts + 1 })]);
      });

      it("is marked failed once its attempts are used up", async () => {
        await strand(5, after(-2 * MINUTE));
        await run();
        expect(captured).toEqual([]);
        expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", attempts: 5, lastError: "timed out" })]);
      });

      it("is left alone while its last attempt may still be running, and in other projects", async () => {
        const other = await createProject();
        try {
          await strand(5, after(-30_000));
          await getDb().insert(securityAlertDeliveries).values({
            projectId: other, rule: "token_replay", severity: "high", format: "generic", status: "pending",
            attempts: 5, flagCount: 1, updatedAt: after(-10 * MINUTE),
          });
          await run();
          expect([...await deliveries(), ...await deliveries(other)].map((d) => d.status)).toEqual(["pending", "pending"]);
        } finally {
          await deleteProject(other);
        }
      });
    });

    it("leaves what doesn't fit the time budget for the next run", async () => {
      await configure(generic());
      await seed(1);
      await seed(1, { rule: "scraper_reads" });
      await seed(1, { rule: "token_replay" });
      // The budget must outlast the queries before the first send, even on a remote database, and the delay
      // must outlast the budget but not the 5 s send timeout.
      const slowRun = (ms: number) => sendAlertsForProject(projectId, after(ms), { budgetMs: 2000 });
      answer = { status: 500, delayMs: 2500 };
      await slowRun(0);
      expect(payloads().map((p) => p.rule)).toEqual(["login_guessing_source"]);
      expect((await flags()).filter((f) => f.alertSeverity === null)).toHaveLength(2);
      expect(await deliveries()).toHaveLength(1);

      answer = { status: 200, delayMs: 2500 };
      await slowRun(2 * MINUTE); // the retry uses it up
      expect(captured).toHaveLength(2);
      answer = { status: 200 };
      await run(4 * MINUTE);
      expect(payloads().slice(2).map((p) => p.rule)).toEqual(["scraper_reads", "token_replay"]);
      expect((await deliveries()).map((d) => d.status)).toEqual(["sent", "sent", "sent"]);
    });

    it("retries with the current settings", async () => {
      await configure(generic());
      await seed(1);
      answer = { status: 500 };
      await run();
      answer = { status: 200 };
      await configure({ format: "ntfy", url: `${origin}/topic` });
      await run(2 * MINUTE);
      expect(captured.map((c) => c.path)).toEqual(["/hook", "/topic"]);
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "sent", format: "ntfy" })]);
    });

    it("leaves deleted flags out of a retry, and gives up when none remain", async () => {
      await configure(generic());
      const [first] = await seed(2);
      answer = { status: 500 };
      await run();
      await getDb().delete(securityFlags).where(eq(securityFlags.id, first!.id));
      await run(2 * MINUTE);
      expect(payloads().map((p) => p.flagCount)).toEqual([2, 1]);

      await getDb().delete(securityFlags).where(eq(securityFlags.projectId, projectId));
      await run(4 * MINUTE);
      await run(6 * MINUTE);
      expect(captured).toHaveLength(2);
      expect(await deliveries()).toEqual([expect.objectContaining({ status: "failed", lastError: "flags no longer exist" })]);
    });
  });

  describe("POST /admin/security/alerts/test", () => {
    const post = (token?: string, id = projectId) => api("POST", `${base(id)}/admin/security/alerts/test`, { token });
    const token = async (over: { owner?: boolean; admin?: boolean; readonly?: boolean }) =>
      signToken((await createUser(projectId)).id, "visitor", false, false, over.owner, over.admin, projectId, over.readonly);

    it("refuses everyone but a writable owner, sending nothing", async () => {
      await configure(generic());
      expect((await post()).status).toBe(401);
      const refused = [
        [(await createUser(projectId)).token, undefined],
        [await token({ owner: true, readonly: true }), "security/ledger-denied"],
        [await token({ admin: true }), "roles/owner-only"],
      ] as const;
      for (const [who, code] of refused) {
        const res = await post(who);
        expect(res.status).toBe(403);
        if (code) expect(res.body.code).toBe(code);
      }
      expect(captured).toEqual([]);
    });

    it("sends a marked sample, touching no flag and recording no delivery; a rapid repeat is 429", async () => {
      await configure(generic());
      await seed(1);
      const owner = await token({ owner: true });
      const res = await post(owner);
      expect([res.status, res.body]).toEqual([200, { status: "sent" }]);
      expect(payloads()).toEqual([expect.objectContaining({ type: "security.alert", test: true, message: "TEST — no action needed" })]);
      expect(payloads()[0].flags[0].subjectValue).toBe("203.0.113.7");
      expect(await deliveries()).toEqual([]);
      expect((await flags())[0]!.alertSeverity).toBeNull();

      const again = await post(owner);
      expect(again.status).toBe(429);
      expect(again.body.code).toBe("security/alert-test-too-soon");
      // The same project, spelled differently, with a token that isn't bound to one spelling.
      const unbound = await signToken((await createUser(projectId)).id, "visitor", false, false, true);
      expect((await post(unbound, projectId.toUpperCase())).status).toBe(429);
      expect(captured).toHaveLength(1);
    });

    it("says when no target is configured, and that doesn't count against the limit", async () => {
      const owner = await token({ owner: true });
      for (let i = 0; i < 2; i += 1) {
        const res = await post(owner);
        expect([res.status, res.body]).toEqual([200, { status: "not-configured" }]);
      }
      await configure(generic());
      expect((await post(owner)).body).toEqual({ status: "sent" });
    });

    it("reports a failure without any network detail", async () => {
      await configure({ ...generic(), url: "http://127.0.0.1:1/hook" });
      const res = await post(await token({ owner: true }));
      expect([res.status, res.body]).toEqual([200, { status: "failed", reason: "connection failed" }]);
    });
  });
});
