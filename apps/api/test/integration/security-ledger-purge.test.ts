// Integration: the signal-ledger retention purge (@agora/core lib/security-ledger-purge) and its
// secret-gated cron route. The purge spans ALL projects, so the direct-call cases pass a `now` far in
// the past — nothing another test wrote is old enough to be touched — and every assertion on rows is
// filtered to this file's own project.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { purgeSecurityLedger } from "@agora/core/lib/security-ledger-purge";
import { getDb } from "../../src/db/index.js";
import { securityActivityHourly, securityAlertDeliveries, securityEvents, securityFlags } from "../../src/db/schema/index.js";
import { env } from "../../src/lib/env.js";
import { api, createProject, deleteProject } from "./helpers.js";

const DAY = 86_400_000;
const NOW = new Date("2001-01-01T00:00:00.000Z");
const daysBefore = (from: Date, days: number) => new Date(from.getTime() - days * DAY);

describe("security ledger purge (integration)", () => {
  let projectId: string;
  let otherProjectId: string;

  const addEvent = (occurredAt: Date) =>
    getDb().insert(securityEvents).values({
      projectId, occurredAt, eventType: "login", outcome: "success", service: "api",
    });
  const addActivity = (hour: Date) =>
    getDb().insert(securityActivityHourly).values({
      projectId, hour, routeClass: "entities", isWrite: false, requests: 1,
    });
  const addFlag = (lastSeenAt: Date, over: Partial<typeof securityFlags.$inferInsert> = {}) =>
    getDb().insert(securityFlags).values({
      projectId, rule: "token_replay", severity: "high", subjectType: "profile", subjectValue: randomUUID(),
      count: 1, peakCount: 1, firstSeenAt: lastSeenAt, lastSeenAt, ...over,
    });
  const addDelivery = (createdAt: Date, over: Partial<typeof securityAlertDeliveries.$inferInsert> = {}) =>
    getDb().insert(securityAlertDeliveries).values({
      projectId, rule: "token_replay", severity: "high", format: "generic", flagCount: 1, createdAt, ...over,
    });
  const flagTimes = async (project = projectId) =>
    (await getDb().select().from(securityFlags).where(eq(securityFlags.projectId, project)))
      .map((r) => `${r.status} ${r.lastSeenAt.toISOString()}`).sort();
  const deliveryTimes = async (project = projectId) =>
    (await getDb().select().from(securityAlertDeliveries).where(eq(securityAlertDeliveries.projectId, project)))
      .map((r) => `${r.status} ${r.createdAt.toISOString()}`).sort();
  const eventTimes = async () =>
    (await getDb().select().from(securityEvents).where(eq(securityEvents.projectId, projectId)))
      .map((r) => r.occurredAt.toISOString());
  const activityHours = async () =>
    (await getDb().select().from(securityActivityHourly).where(eq(securityActivityHourly.projectId, projectId)))
      .map((r) => r.hour.toISOString());

  beforeAll(async () => {
    projectId = await createProject();
    otherProjectId = await createProject();
  });
  beforeEach(async () => {
    await getDb().delete(securityEvents).where(eq(securityEvents.projectId, projectId));
    await getDb().delete(securityActivityHourly).where(eq(securityActivityHourly.projectId, projectId));
    for (const project of [projectId, otherProjectId]) {
      await getDb().delete(securityFlags).where(eq(securityFlags.projectId, project));
      await getDb().delete(securityAlertDeliveries).where(eq(securityAlertDeliveries.projectId, project));
    }
  });
  afterAll(async () => {
    await deleteProject(projectId);
    await deleteProject(otherProjectId);
  });

  it("deletes events older than 180 days and keeps newer ones", async () => {
    await addEvent(daysBefore(NOW, 181));
    await addEvent(daysBefore(NOW, 179));

    const result = await purgeSecurityLedger(NOW);

    expect(result.events).toBeGreaterThanOrEqual(1);
    expect(await eventTimes()).toEqual([daysBefore(NOW, 179).toISOString()]);
  });

  it("deletes activity buckets older than 90 days and keeps newer ones", async () => {
    await addActivity(daysBefore(NOW, 91));
    await addActivity(daysBefore(NOW, 89));

    const result = await purgeSecurityLedger(NOW);

    expect(result.activity).toBeGreaterThanOrEqual(1);
    expect(await activityHours()).toEqual([daysBefore(NOW, 89).toISOString()]);
  });

  it("deletes flags of every status last seen over 180 days ago, in every project, and keeps newer ones", async () => {
    const [old, recent] = [daysBefore(NOW, 181), daysBefore(NOW, 179)];
    for (const status of ["open", "dismissed", "expired"] as const) {
      await addFlag(old, { status });
      await addFlag(recent, { status, firstSeenAt: old }); // judged by when it was last seen
    }
    await addFlag(old, { projectId: otherProjectId });
    await addFlag(recent, { projectId: otherProjectId });

    const result = await purgeSecurityLedger(NOW);

    expect(result.flags).toBeGreaterThanOrEqual(4);
    expect(await flagTimes()).toEqual(["dismissed", "expired", "open"].map((s) => `${s} ${recent.toISOString()}`));
    expect(await flagTimes(otherProjectId)).toEqual([`open ${recent.toISOString()}`]);
  });

  it("deletes alert deliveries created over 180 days ago, in every project, and keeps newer ones", async () => {
    const [old, recent] = [daysBefore(NOW, 181), daysBefore(NOW, 179)];
    for (const status of ["pending", "sent", "failed"] as const) {
      await addDelivery(old, { status });
      await addDelivery(recent, { status });
    }
    await addDelivery(old, { projectId: otherProjectId });
    await addDelivery(recent, { projectId: otherProjectId });

    const result = await purgeSecurityLedger(NOW);

    expect(result.deliveries).toBeGreaterThanOrEqual(4);
    expect(await deliveryTimes()).toEqual(["failed", "pending", "sent"].map((s) => `${s} ${recent.toISOString()}`));
    expect(await deliveryTimes(otherProjectId)).toEqual([`pending ${recent.toISOString()}`]);
  });

  describe("POST /internal/cron/purge-security-ledger", () => {
    const PATH = "/internal/cron/purge-security-ledger";
    const SECRET = "purge_test_secret";
    const mutableEnv = env as { CRON_SECRET?: string };
    let saved: string | undefined;

    beforeAll(() => { saved = mutableEnv.CRON_SECRET; mutableEnv.CRON_SECRET = SECRET; });
    afterAll(() => { mutableEnv.CRON_SECRET = saved; });

    it("rejects a wrong secret and deletes nothing", async () => {
      const old = daysBefore(new Date(), 200);
      await addEvent(old);

      const r = await api("POST", PATH, { headers: { "x-cron-secret": "wrong" } });

      expect(r.status).toBe(401);
      expect(r.body.code).toBe("cron/unauthorized");
      expect(await eventTimes()).toEqual([old.toISOString()]);
    });

    it("purges and returns the counts with the right secret", async () => {
      await addEvent(daysBefore(new Date(), 200));
      await addActivity(daysBefore(new Date(), 100));
      await addFlag(daysBefore(new Date(), 200));
      await addDelivery(daysBefore(new Date(), 200));

      const r = await api("POST", PATH, { headers: { "x-cron-secret": SECRET } });

      expect(r.status).toBe(200);
      expect(r.body.events).toBeGreaterThanOrEqual(1);
      expect(r.body.activity).toBeGreaterThanOrEqual(1);
      expect(r.body.flags).toBeGreaterThanOrEqual(1);
      expect(r.body.deliveries).toBeGreaterThanOrEqual(1);
      expect(await eventTimes()).toEqual([]);
      expect(await activityHours()).toEqual([]);
      expect(await flagTimes()).toEqual([]);
      expect(await deliveryTimes()).toEqual([]);
    });
  });
});
