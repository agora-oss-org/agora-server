// Signal-ledger read API, detection flags and status, and the security alert test, mounted at
// /v7/:projectId/admin/security. Every route is gated by requireLedgerReader and scoped to the request's
// project.
import { Hono, type Context } from "hono";
import { and, count, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  dismissSecurityFlagSchema, securityActivityQuerySchema, securityEventsQuerySchema, securityFlagsQuerySchema,
  updateSecurityFlagSchema,
} from "@agora-server/contract";
import { getDb } from "../db/index.js";
import { securityActivityHourly, securityEvents, securityFlags } from "../db/schema/index.js";
import type { Variables } from "../http/context.js";
import { paginate, readPagination } from "../http/envelope.js";
import { Errors } from "../http/errors.js";
import { logger } from "../lib/logger.js";
import { assertSettingsWritable, requireProjectOwner } from "../lib/project-roles.js";
import { sendTestAlert } from "../lib/security-alerts.js";
import { requireLedgerReader } from "../lib/security-ledger-access.js";
import { securityDetectorStatus } from "../lib/security-status.js";
import { shapeSecurityActivity, shapeSecurityEvent } from "../lib/shape-security.js";
import { shapeSecurityFlag } from "../lib/shape-security-flags.js";
import { parseBody } from "../lib/validation.js";
import { requireAuth } from "../middleware/auth.js";

function parseFilters<Output>(schema: z.ZodType<Output, z.ZodTypeDef, unknown>, c: Context): Output {
  const result = schema.safeParse(c.req.query());
  if (!result.success) {
    const issue = result.error.issues[0];
    // An unknown name has no path of its own; name it as the field.
    const field = issue?.code === "unrecognized_keys" ? issue.keys[0] : issue?.path.join(".");
    throw Errors.badRequest("security/invalid-filter", issue?.message ?? "Invalid filter", field || undefined);
  }
  return result.data;
}

/** The `:id` flag, only within the request's project. */
function flagInProject(c: Context<{ Variables: Variables }>): SQL | undefined {
  const id = z.string().uuid().safeParse(c.req.param("id"));
  if (!id.success) throw Errors.badRequest("security/invalid-filter", "Invalid flag id", "id");
  return and(eq(securityFlags.id, id.data), eq(securityFlags.projectId, c.var.projectId));
}

const flagNotFound = () => Errors.notFound("security/flag-not-found", "Flag not found");

/** No body is an empty object. Malformed JSON is undefined, which every schema refuses: a dismissal must not
 *  go through without the note that was meant to be on it. */
async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return undefined; }
}

const DISMISS_MS = 24 * 3_600_000;

const ALERT_TEST_INTERVAL_MS = 10_000;
const lastAlertTest = new Map<string, number>();

/** One test alert per project per 10 s in this process, so the button can't be used to hammer a target. */
function takeAlertTestSlot(projectId: string): void {
  const now = performance.now();
  for (const [id, at] of lastAlertTest) if (now - at >= ALERT_TEST_INTERVAL_MS) lastAlertTest.delete(id);
  if (lastAlertTest.has(projectId)) {
    throw Errors.tooManyRequests("security/alert-test-too-soon", "Wait a few seconds before sending another test alert");
  }
  lastAlertTest.set(projectId, now);
}

export const adminSecurityRoutes = new Hono<{ Variables: Variables }>()
  // GET /admin/security/events — individual security events, newest first.
  .get("/events", requireAuth, async (c) => {
    requireLedgerReader(c);
    const q = parseFilters(securityEventsQuerySchema, c);
    const { page, limit, offset } = readPagination(c);

    const t = securityEvents;
    const filters: SQL[] = [eq(t.projectId, c.var.projectId)];
    if (q.type) filters.push(eq(t.eventType, q.type));
    if (q.outcome) filters.push(eq(t.outcome, q.outcome));
    if (q.profileId) filters.push(sql`${t.profileId} = ${q.profileId}::uuid`);
    if (q.ip) filters.push(sql`${t.ip} = ${q.ip}::inet`);
    if (q.ipRange) filters.push(sql`${t.ip} <<= ${q.ipRange}::cidr`);
    if (q.identifier) filters.push(eq(t.identifier, q.identifier));
    if (q.since) filters.push(sql`${t.occurredAt} >= ${q.since}::timestamptz`);
    if (q.until) filters.push(sql`${t.occurredAt} < ${q.until}::timestamptz`);
    const where = and(...filters);

    const [rows, [total]] = await Promise.all([
      // id breaks timestamp ties so pages are stable.
      getDb().select().from(t).where(where).orderBy(desc(t.occurredAt), desc(t.id)).limit(limit).offset(offset),
      getDb().select({ n: count() }).from(t).where(where),
    ]);
    return c.json(paginate(rows.map(shapeSecurityEvent), total?.n ?? 0, page, limit));
  })
  // GET /admin/security/activity — hourly request counters, newest first.
  .get("/activity", requireAuth, async (c) => {
    requireLedgerReader(c);
    const q = parseFilters(securityActivityQuerySchema, c);
    const { page, limit, offset } = readPagination(c);

    const t = securityActivityHourly;
    const filters: SQL[] = [eq(t.projectId, c.var.projectId)];
    if (q.profileId) filters.push(sql`${t.profileId} = ${q.profileId}::uuid`);
    if (q.ip) filters.push(sql`${t.ip} = ${q.ip}::inet`);
    if (q.ipRange) filters.push(sql`${t.ip} <<= ${q.ipRange}::cidr`);
    if (q.routeClass) filters.push(eq(t.routeClass, q.routeClass));
    if (q.since) filters.push(sql`${t.hour} >= ${q.since}::timestamptz`);
    if (q.until) filters.push(sql`${t.hour} < ${q.until}::timestamptz`);
    const where = and(...filters);

    const [rows, [total]] = await Promise.all([
      // Many buckets share an hour; the rest of the unique key makes the order total so pages are stable.
      getDb().select().from(t).where(where)
        .orderBy(desc(t.hour), t.profileId, t.ip, t.routeClass, t.isWrite).limit(limit).offset(offset),
      getDb().select({ n: count() }).from(t).where(where),
    ]);
    return c.json(paginate(rows.map(shapeSecurityActivity), total?.n ?? 0, page, limit));
  })
  // GET /admin/security/flags — what the detection rules raised, most recently seen first.
  .get("/flags", requireAuth, async (c) => {
    requireLedgerReader(c);
    const q = parseFilters(securityFlagsQuerySchema, c);
    const { page, limit, offset } = readPagination(c);

    const t = securityFlags;
    const filters: SQL[] = [eq(t.projectId, c.var.projectId)];
    if (q.status) filters.push(eq(t.status, q.status));
    if (q.severity) filters.push(eq(t.severity, q.severity));
    if (q.rule) filters.push(eq(t.rule, q.rule));
    if (q.subjectType) filters.push(eq(t.subjectType, q.subjectType));
    if (q.subjectValue) filters.push(eq(t.subjectValue, q.subjectValue));
    if (q.since) filters.push(sql`${t.lastSeenAt} >= ${q.since}::timestamptz`);
    if (q.until) filters.push(sql`${t.lastSeenAt} < ${q.until}::timestamptz`);
    const where = and(...filters);

    const [rows, [total]] = await Promise.all([
      // One run stamps all its flags alike; id breaks the ties so pages are stable.
      getDb().select().from(t).where(where).orderBy(desc(t.lastSeenAt), desc(t.id)).limit(limit).offset(offset),
      getDb().select({ n: count() }).from(t).where(where),
    ]);
    return c.json(paginate(rows.map(shapeSecurityFlag), total?.n ?? 0, page, limit));
  })
  // GET /admin/security/flags/:id
  .get("/flags/:id", requireAuth, async (c) => {
    requireLedgerReader(c);
    const [row] = await getDb().select().from(securityFlags).where(flagInProject(c)).limit(1);
    if (!row) throw flagNotFound();
    return c.json(shapeSecurityFlag(row));
  })
  // POST /admin/security/flags/:id/dismiss — closes an open flag; its rule raises nothing for the same
  // subject for 24 h.
  .post("/flags/:id/dismiss", requireAuth, async (c) => {
    requireLedgerReader(c);
    const flag = flagInProject(c);
    const { note } = parseBody(dismissSecurityFlagSchema, await jsonBody(c), "security");
    const now = new Date();
    // The status condition is in the update, so the checker or another admin can't close it in between.
    const [row] = await getDb().update(securityFlags).set({
      status: "dismissed", dismissedById: c.var.auth!.userId, dismissedAt: now,
      suppressUntil: new Date(now.getTime() + DISMISS_MS), updatedAt: now, ...(note !== undefined ? { note } : {}),
    }).where(and(flag, eq(securityFlags.status, "open"))).returning();
    if (!row) {
      const [exists] = await getDb().select({ id: securityFlags.id }).from(securityFlags).where(flag).limit(1);
      if (!exists) throw flagNotFound();
      throw Errors.conflict("security/flag-not-open", "Only an open flag can be dismissed");
    }
    logger.info("security flag dismissed");
    return c.json(shapeSecurityFlag(row));
  })
  // PATCH /admin/security/flags/:id — sets or clears the note, whatever the flag's status.
  .patch("/flags/:id", requireAuth, async (c) => {
    requireLedgerReader(c);
    const flag = flagInProject(c);
    const { note } = parseBody(updateSecurityFlagSchema, await jsonBody(c), "security");
    const [row] = await getDb().update(securityFlags).set({ note, updatedAt: new Date() }).where(flag).returning();
    if (!row) throw flagNotFound();
    return c.json(shapeSecurityFlag(row));
  })
  // GET /admin/security/status — the checker's last run, which rules can run, and the last alert.
  .get("/status", requireAuth, async (c) => {
    requireLedgerReader(c);
    return c.json(await securityDetectorStatus(c.var.projectId, new Date()));
  })
  // POST /admin/security/alerts/test — sends a marked sample to the saved alert target. Owner only. A
  // failed send is a 200 that says why in one of a few fixed phrases.
  .post("/alerts/test", requireAuth, async (c) => {
    requireLedgerReader(c);
    requireProjectOwner(c);
    assertSettingsWritable(c);
    const slot = c.var.projectId.toLowerCase(); // the id is as the URL spells it
    takeAlertTestSlot(slot);
    const result = await sendTestAlert(c.var.projectId);
    if (result.status === "not-configured") lastAlertTest.delete(slot); // nothing was sent
    return c.json(result);
  });
