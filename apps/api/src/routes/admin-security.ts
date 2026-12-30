// Signal-ledger read API and the security alert test, mounted at /v7/:projectId/admin/security. Every route
// is gated by requireLedgerReader and scoped to the request's project.
import { Hono, type Context } from "hono";
import { and, count, desc, eq, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import { securityActivityQuerySchema, securityEventsQuerySchema } from "@agora-server/contract";
import { getDb } from "../db/index.js";
import { securityActivityHourly, securityEvents } from "../db/schema/index.js";
import type { Variables } from "../http/context.js";
import { paginate, readPagination } from "../http/envelope.js";
import { Errors } from "../http/errors.js";
import { assertSettingsWritable, requireProjectOwner } from "../lib/project-roles.js";
import { sendTestAlert } from "../lib/security-alerts.js";
import { requireLedgerReader } from "../lib/security-ledger-access.js";
import { shapeSecurityActivity, shapeSecurityEvent } from "../lib/shape-security.js";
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
