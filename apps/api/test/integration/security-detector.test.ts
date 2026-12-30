// Integration: the security checker (lib/security-detector). Each test owns a project, writes ledger rows
// at explicit times and runs the checker at a fixed `now`. A full sweep covers every project in the
// database, so its assertions on rows are filtered to this file's own projects.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { resetDbResolver, setDbResolver } from "@agora/core/db";
import { api, createProject, deleteProject } from "./helpers.js";
import { getDb } from "../../src/db/index.js";
import { projects, securityDetectorRuns, securityEvents, securityFlags } from "../../src/db/schema/index.js";
import { env } from "../../src/lib/env.js";
import { logger } from "../../src/lib/logger.js";
import { sendAlertsForProject } from "../../src/lib/security-alerts.js";
import { invalidateSecurityConfig } from "../../src/lib/security-config.js";
import { detectProject, runSecurityDetection } from "../../src/lib/security-detector.js";
import { RULES } from "../../src/lib/security-rules/registry.js";
import type { Rule } from "../../src/lib/security-rules/types.js";

vi.mock("../../src/lib/security-alerts.js", () => ({ sendAlertsForProject: vi.fn(async () => {}) }));
const alerts = vi.mocked(sendAlertsForProject);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date("2026-12-10T12:00:00Z");
const after = (ms: number) => new Date(NOW.getTime() + ms);
const IP = "203.0.113.9";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const ruleNamed = (key: Rule["key"]) => RULES.find((r) => r.key === key)!;
const failing = (key: Rule["key"], message = "secret-detail 203.0.113.9"): Rule =>
  ({ key, source: "ledger", run: async () => { throw new Error(message); } });

/** The arguments of each call; the logger wrapper passes an absent one on as undefined. */
const logged = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => call.filter((arg) => arg !== undefined));

describe("security detector", () => {
  let projectId: string;
  let otherProjectId: string;

  beforeEach(async () => {
    alerts.mockReset().mockResolvedValue(undefined);
    projectId = await createProject();
    otherProjectId = await createProject();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await deleteProject(projectId);
    await deleteProject(otherProjectId);
  });

  /** `n` signups from one IP, just before `at`: five are enough for `signup_flood_ip` and no other rule. */
  const seedSignups = (n: number, { at = NOW, project = projectId, ip = IP } = {}) =>
    getDb().insert(securityEvents).values(Array.from({ length: n }, (_, i) => ({
      projectId: project, eventType: "signup" as const, outcome: "success" as const, service: "api" as const,
      ip, identifier: `new${i}@example.com`, occurredAt: new Date(at.getTime() - MINUTE),
    })));
  const seedReplays = (n: number) =>
    getDb().insert(securityEvents).values(Array.from({ length: n }, () => ({
      projectId, eventType: "token_reuse_detected" as const, outcome: "failure" as const, service: "api" as const,
      ip: IP, profileId: randomUUID(), detail: { reason: "rotated" }, occurredAt: new Date(NOW.getTime() - MINUTE),
    })));

  const flags = (project = projectId) =>
    getDb().select().from(securityFlags).where(eq(securityFlags.projectId, project))
      .orderBy(asc(securityFlags.createdAt), asc(securityFlags.rule));
  const runRow = async (project = projectId) =>
    (await getDb().select().from(securityDetectorRuns).where(eq(securityDetectorRuns.projectId, project)))[0];
  const configure = async (rules: Record<string, unknown>) => {
    await getDb().update(projects).set({ securityConfig: { rules } }).where(eq(projects.id, projectId));
    invalidateSecurityConfig(projectId);
  };
  const dismiss = (suppressUntil: Date) =>
    getDb().update(securityFlags).set({ status: "dismissed", dismissedAt: NOW, suppressUntil })
      .where(eq(securityFlags.projectId, projectId));

  describe("flags", () => {
    it("raises a flag on the first run", async () => {
      await seedSignups(5);

      expect(await detectProject(projectId, NOW)).toEqual({
        skipped: false, flagsRaised: 1, rulesRun: RULES.length, rulesFailed: 0, rowsCapped: 0,
      });

      expect(await flags()).toEqual([expect.objectContaining({
        source: "ledger", rule: "signup_flood_ip", severity: "high", status: "open",
        subjectType: "ip", subjectValue: IP, count: 5, peakCount: 5,
        evidence: expect.objectContaining({ attempts: 5, windowEnd: NOW.toISOString() }),
        firstSeenAt: NOW, lastSeenAt: NOW, alertSeverity: null,
      })]);
    });

    it("updates the open flag on the next run instead of raising a second one", async () => {
      await seedSignups(5);
      await detectProject(projectId, NOW);
      await getDb().update(securityFlags).set({ alertSeverity: "low" }).where(eq(securityFlags.projectId, projectId));
      await seedSignups(2);

      const later = after(2 * MINUTE);
      expect(await detectProject(projectId, later)).toMatchObject({ flagsRaised: 0, rulesFailed: 0 });

      expect(await flags()).toEqual([expect.objectContaining({
        count: 7, peakCount: 7, evidence: expect.objectContaining({ attempts: 7, windowEnd: later.toISOString() }),
        firstSeenAt: NOW, lastSeenAt: later, updatedAt: later, alertSeverity: "low",
      })]);
    });

    it("keeps the peak when the count falls", async () => {
      await seedSignups(3, { at: after(-50 * MINUTE) });
      await seedSignups(5);
      await detectProject(projectId, NOW);
      await detectProject(projectId, after(20 * MINUTE)); // the first three have left the window

      expect(await flags()).toEqual([expect.objectContaining({ count: 5, peakCount: 8 })]);
    });

    it("raises the severity when the setting rises, and never lowers it", async () => {
      await seedSignups(5);
      const severityAfter = async (severity: string, minutes: number) => {
        await configure({ signup_flood_ip: { severity } });
        await detectProject(projectId, after(minutes * MINUTE));
        return (await flags()).map((f) => f.severity);
      };
      expect(await severityAfter("low", 0)).toEqual(["low"]);
      expect(await severityAfter("high", 2)).toEqual(["high"]);
      expect(await severityAfter("medium", 4)).toEqual(["high"]);
    });

    it("leaves another project's flags and ledger rows alone", async () => {
      await seedSignups(5, { project: otherProjectId });
      await detectProject(otherProjectId, NOW);
      const before = await flags(otherProjectId);
      expect(before).toHaveLength(1);

      await seedSignups(6);
      await detectProject(projectId, after(25 * HOUR));

      expect(await flags(otherProjectId)).toEqual(before);
      expect(await flags()).toEqual([]);
    });
  });

  describe("dismissed subjects", () => {
    it("raise nothing until the suppression ends, then a new flag", async () => {
      await seedSignups(5);
      await detectProject(projectId, NOW);
      await dismiss(after(10 * MINUTE));

      expect(await detectProject(projectId, after(9 * MINUTE))).toMatchObject({ flagsRaised: 0, rulesFailed: 0 });
      expect((await flags()).map((f) => f.status)).toEqual(["dismissed"]);

      const end = after(10 * MINUTE);
      expect(await detectProject(projectId, end)).toMatchObject({ flagsRaised: 1 });
      const [dismissed, raised] = (await flags()).sort((a, b) => a.status.localeCompare(b.status));
      expect(dismissed).toMatchObject({ status: "dismissed", lastSeenAt: NOW });
      expect(raised).toMatchObject({ status: "open", firstSeenAt: end, lastSeenAt: end });
    });

    it("do not silence another subject", async () => {
      await seedSignups(5);
      await detectProject(projectId, NOW);
      await dismiss(after(24 * HOUR));
      await seedSignups(5, { ip: "203.0.113.10" });

      expect(await detectProject(projectId, after(MINUTE))).toMatchObject({ flagsRaised: 1 });
      expect((await flags()).filter((f) => f.status === "open").map((f) => f.subjectValue)).toEqual(["203.0.113.10"]);
    });
  });

  describe("a dismissal", () => {
    it.each([
      ["in another project", () => ({ projectId: otherProjectId, rule: "signup_flood_ip" as const })],
      ["under another rule", () => ({ projectId, rule: "login_guessing_source" as const })],
    ])("of the same subject %s suppresses nothing", async (_where, elsewhere) => {
      await getDb().insert(securityFlags).values({
        ...elsewhere(), severity: "high", status: "dismissed", subjectType: "ip", subjectValue: IP,
        count: 5, peakCount: 5, dismissedAt: NOW, suppressUntil: after(24 * HOUR),
      });
      await seedSignups(5);
      expect(await detectProject(projectId, NOW)).toMatchObject({ flagsRaised: 1 });
    });
  });

  describe("expiry", () => {
    it("expires an open flag its rule has not matched for 24 hours", async () => {
      await seedSignups(5);
      await detectProject(projectId, NOW);

      await detectProject(projectId, after(24 * HOUR - 1));
      expect((await flags()).map((f) => f.status)).toEqual(["open"]);

      const end = after(24 * HOUR);
      await detectProject(projectId, end);
      expect(await flags()).toEqual([expect.objectContaining({ status: "expired", lastSeenAt: NOW, updatedAt: end })]);
    });

    it("expires the flags of a rule that has been switched off", async () => {
      await seedSignups(5);
      await detectProject(projectId, NOW);
      await configure({ signup_flood_ip: { enabled: false } });

      expect(await detectProject(projectId, after(24 * HOUR))).toMatchObject({ rulesRun: RULES.length - 1 });
      expect((await flags()).map((f) => f.status)).toEqual(["expired"]);
    });

    it("leaves a dismissed flag dismissed", async () => {
      await seedSignups(5);
      await detectProject(projectId, NOW);
      await dismiss(after(HOUR));
      await detectProject(projectId, after(48 * HOUR));
      expect((await flags()).map((f) => f.status)).toEqual(["dismissed"]);
    });
  });

  describe("rules", () => {
    it("keeps the other rules' flags when one throws, and records and logs only its key", async () => {
      const error = vi.spyOn(logger, "error");
      await seedSignups(5);

      const result = await detectProject(projectId, NOW, () => [failing("token_replay"), ruleNamed("signup_flood_ip")]);

      expect(result).toEqual({ skipped: false, flagsRaised: 1, rulesRun: 2, rulesFailed: 1, rowsCapped: 0 });
      expect((await flags()).map((f) => f.rule)).toEqual(["signup_flood_ip"]);
      expect(await runRow()).toMatchObject({
        rulesRun: 2, rulesFailed: 1, lastError: "1 rule failed: token_replay", lastFinishedAt: expect.any(Date),
      });
      expect(logged(error)).toEqual([["security rule failed: token_replay"]]);

      await detectProject(projectId, after(2 * MINUTE));
      expect(await runRow()).toMatchObject({ rulesFailed: 0, lastError: null });
    });

    it("survives a rule whose query fails inside its transaction", async () => {
      await seedSignups(5);
      const broken: Rule = {
        key: "token_replay", source: "ledger",
        run: async () => { await getDb().execute(sql`select 1 / 0`); return []; },
      };
      expect(await detectProject(projectId, NOW, () => [broken, ruleNamed("signup_flood_ip")]))
        .toMatchObject({ flagsRaised: 1, rulesFailed: 1 });
    });

    it("runs each rule in its own transaction, under a statement timeout that ends with it", async () => {
      const seen: { timeout: string; tx: string }[] = [];
      const probe: Rule = {
        key: "token_replay", source: "ledger",
        run: async () => {
          // Two statements share a transaction id only inside one transaction.
          const read = async () => (await getDb().execute<{ timeout: string; tx: string }>(sql`
            select current_setting('statement_timeout') as "timeout", pg_current_xact_id()::text as "tx"`))[0]!;
          const [first, second] = [await read(), await read()];
          expect(second).toEqual(first);
          seen.push(first);
          return [];
        },
      };
      expect(await detectProject(projectId, NOW, () => [probe, probe])).toMatchObject({ rulesFailed: 0 });

      expect(seen.map((s) => s.timeout)).toEqual(["10s", "10s"]);
      expect(seen[0]!.tx).not.toBe(seen[1]!.tx);
      const [outside] = await getDb().execute<{ timeout: string }>(sql`select current_setting('statement_timeout') as "timeout"`);
      expect(outside!.timeout).not.toBe("10s");
    });

    it("records a rule that hit the subject limit", async () => {
      await seedReplays(201);
      expect(await detectProject(projectId, NOW)).toMatchObject({ flagsRaised: 200, rowsCapped: 1, rulesFailed: 0 });
      expect(await runRow()).toMatchObject({ rowsCapped: 1 });
    });
  });

  describe("the lease", () => {
    const hold = (leaseExpiresAt: Date) =>
      getDb().insert(securityDetectorRuns).values({ projectId, leaseOwner: "someone-else", leaseExpiresAt });

    it("is cleared after a run, which records its health", async () => {
      await detectProject(projectId, NOW);
      expect(await runRow()).toMatchObject({
        leaseOwner: null, leaseExpiresAt: null, lastStartedAt: NOW, lastFinishedAt: expect.any(Date), lastError: null,
        rulesRun: RULES.length, rulesFailed: 0, rowsCapped: 0,
      });
    });

    it("lasts five minutes and is held while the rules run", async () => {
      let during: Awaited<ReturnType<typeof runRow>>;
      let overlapping: Awaited<ReturnType<typeof detectProject>> | undefined;
      const probe: Rule = {
        key: "token_replay", source: "ledger",
        run: async () => {
          during = await runRow();
          overlapping = await detectProject(projectId, after(2 * MINUTE));
          return [];
        },
      };
      await detectProject(projectId, NOW, () => [probe]);
      expect(during).toMatchObject({ leaseOwner: expect.any(String), leaseExpiresAt: after(5 * MINUTE), lastStartedAt: NOW });
      expect(overlapping).toMatchObject({ skipped: true });
    });

    it("skips the project while someone else holds it, and writes nothing", async () => {
      await seedSignups(5);
      await hold(after(1));
      const before = await runRow();

      expect(await detectProject(projectId, NOW)).toEqual({
        skipped: true, flagsRaised: 0, rulesRun: 0, rulesFailed: 0, rowsCapped: 0,
      });
      expect(await flags()).toEqual([]);
      expect(await runRow()).toEqual(before);
      expect(alerts).not.toHaveBeenCalled();
    });

    it("is taken over once it has expired", async () => {
      await seedSignups(5);
      await hold(NOW);
      expect(await detectProject(projectId, NOW)).toMatchObject({ skipped: false, flagsRaised: 1 });
      expect(await runRow()).toMatchObject({ leaseOwner: null, lastFinishedAt: expect.any(Date) });
    });

    it.each(["free", "expired"])("goes to exactly one of two runs that start together (%s)", async (state) => {
      if (state === "expired") await hold(NOW);
      // The rule holds until the other run has been turned away or has, wrongly, got here too.
      let entered = 0;
      let release!: () => void;
      const bothTried = new Promise<void>((resolve) => { release = resolve; });
      const holding: Rule = {
        key: "token_replay", source: "ledger",
        run: async () => { if (++entered === 2) release(); await bothTried; return []; },
      };
      const run = async () => {
        const result = await detectProject(projectId, NOW, () => [holding]);
        release();
        return result;
      };
      const results = await Promise.all([run(), run()]);
      expect(results.map((r) => r.skipped).sort()).toEqual([false, true]);
    });

    it("records when the run really finished", async () => {
      const slow: Rule = { key: "token_replay", source: "ledger", run: async () => { await sleep(100); return []; } };
      await detectProject(projectId, NOW, () => [slow]);
      const row = (await runRow())!;
      expect(row.lastStartedAt).toEqual(NOW);
      const took = row.lastFinishedAt!.getTime() - NOW.getTime();
      expect(took).toBeGreaterThanOrEqual(95);
      expect(took).toBeLessThan(10_000);
    });

    it("is not cleared by a run that has lost it", async () => {
      const stolen: Rule = {
        key: "token_replay", source: "ledger",
        run: async () => {
          await getDb().update(securityDetectorRuns).set({ leaseOwner: "someone-else", leaseExpiresAt: after(HOUR) })
            .where(eq(securityDetectorRuns.projectId, projectId));
          return [];
        },
      };
      await detectProject(projectId, NOW, () => [stolen]);
      expect(await runRow()).toMatchObject({
        leaseOwner: "someone-else", leaseExpiresAt: after(HOUR), lastFinishedAt: null,
      });
    });

    it("is cleared when the run itself fails, which is recorded without the error's text", async () => {
      const boom = () => { throw new Error("secret-detail"); };
      await expect(detectProject(projectId, NOW, boom)).rejects.toThrow("secret-detail");
      expect(await runRow()).toMatchObject({
        leaseOwner: null, leaseExpiresAt: null, lastFinishedAt: null, lastError: "the run stopped before it finished",
      });
    });
  });

  describe("alerts", () => {
    it("are sent once the flags are written and the lease is released", async () => {
      await seedSignups(5);
      let seen: unknown;
      alerts.mockImplementation(async (id) => { seen = { flags: (await flags(id)).length, lease: (await runRow(id))!.leaseOwner }; });
      await detectProject(projectId, NOW);
      expect(alerts.mock.calls).toEqual([[projectId, expect.any(Date)]]);
      // The time it is by then, not the run's start: how long a run took must not age its send attempts.
      expect(alerts.mock.calls[0]![1].getTime()).toBeGreaterThan(NOW.getTime());
      expect(seen).toEqual({ flags: 1, lease: null });
    });

    it("never fail the run", async () => {
      const error = vi.spyOn(logger, "error");
      alerts.mockRejectedValue(new Error("secret-detail"));
      await seedSignups(5);
      expect(await detectProject(projectId, NOW)).toMatchObject({ flagsRaised: 1, rulesFailed: 0 });
      expect(logged(error)).toEqual([["sending security alerts failed"]]);
    });
  });

  describe("runSecurityDetection", () => {
    afterEach(() => resetDbResolver());

    it("covers every project and carries on past one whose database can't be resolved", async () => {
      const error = vi.spyOn(logger, "error");
      const third = await createProject();
      try {
        for (const project of [projectId, otherProjectId, third]) await seedSignups(5, { project });
        const shared = getDb();
        // The same database behind a handle of the project's own, to tell whether it was used.
        const handles = new Map([projectId, third].map((id) => [id, Object.create(shared) as typeof shared]));
        setDbResolver(async (id) => {
          if (id === otherProjectId) throw new Error("secret-detail");
          return handles.get(id) ?? shared;
        });
        const used = new Map<string, unknown>();
        alerts.mockImplementation(async (id) => { used.set(id, getDb()); });

        const result = await runSecurityDetection(NOW);

        expect(result.projects).toBeGreaterThanOrEqual(3);
        expect(result.flagsRaised).toBeGreaterThanOrEqual(2);
        expect(result.rulesFailed).toBe(0);
        for (const [id, handle] of handles) expect(used.get(id) === handle).toBe(true);
        expect(await flags()).toHaveLength(1);
        expect(await flags(third)).toHaveLength(1);
        expect(await flags(otherProjectId)).toEqual([]);
        expect(logged(error)).toEqual([["security detection failed for a project"]]);
      } finally {
        await deleteProject(third);
      }
    });

    it("gives each project the time it is reached, not the time the sweep began", async () => {
      const leases = new Map<string, Date>();
      const slow: Rule = {
        key: "token_replay", source: "ledger",
        run: async (ctx) => {
          leases.set(ctx.projectId, (await runRow(ctx.projectId))!.leaseExpiresAt!);
          await sleep(200);
          return [];
        },
      };
      await runSecurityDetection(NOW, () => [slow]);

      const rows = [(await runRow())!, (await runRow(otherProjectId))!]
        .sort((a, b) => a.lastStartedAt!.getTime() - b.lastStartedAt!.getTime());
      const [first, second] = rows as [typeof rows[0], typeof rows[0]];
      expect(first.lastStartedAt!.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
      expect(second.lastStartedAt!.getTime()).toBeGreaterThanOrEqual(first.lastFinishedAt!.getTime());
      expect(second.lastStartedAt!.getTime() - first.lastStartedAt!.getTime()).toBeGreaterThanOrEqual(195);
      for (const row of rows) {
        expect(leases.get(row.projectId)!.getTime()).toBe(row.lastStartedAt!.getTime() + 5 * MINUTE);
      }
    });
  });

  describe("POST /internal/cron/security-detect", () => {
    const PATH = "/internal/cron/security-detect";
    const SECRET = "detect_test_secret";
    const mutableEnv = env as { CRON_SECRET?: string };
    let saved: string | undefined;

    beforeEach(async () => {
      saved = mutableEnv.CRON_SECRET;
      mutableEnv.CRON_SECRET = SECRET;
      await seedSignups(5, { at: new Date() });
    });
    afterEach(() => { mutableEnv.CRON_SECRET = saved; });

    const nothingWritten = async () => {
      expect(await flags()).toEqual([]);
      expect(await runRow()).toBeUndefined();
    };

    it("is disabled (503) without a configured secret", async () => {
      mutableEnv.CRON_SECRET = undefined;
      const r = await api("POST", PATH, { headers: { "x-cron-secret": SECRET } });
      expect(r.status).toBe(503);
      expect(r.body.code).toBe("cron/disabled");
      await nothingWritten();
    });

    it("rejects a wrong secret and a missing one, and writes nothing", async () => {
      for (const headers of [{ "x-cron-secret": "wrong" }, undefined]) {
        const r = await api("POST", PATH, { headers });
        expect(r.status).toBe(401);
        expect(r.body.code).toBe("cron/unauthorized");
      }
      await nothingWritten();
    });

    it("runs with the right secret and returns the counts, logging a message only", async () => {
      const info = vi.spyOn(logger, "info");
      const r = await api("POST", PATH, { headers: { "x-cron-secret": SECRET } });
      expect(r.status).toBe(200);
      expect(Object.keys(r.body).sort()).toEqual(["flagsRaised", "projects", "rulesFailed"]);
      expect(r.body.flagsRaised).toBeGreaterThanOrEqual(1);
      expect(await getDb().select().from(securityFlags)
        .where(and(eq(securityFlags.projectId, projectId), eq(securityFlags.status, "open")))).toHaveLength(1);
      const cronLines = logged(info).filter((call) => call.some((arg) => String(arg).startsWith("cron:")));
      expect(cronLines).toEqual([["cron: security detection finished"]]);
    });
  });
});
