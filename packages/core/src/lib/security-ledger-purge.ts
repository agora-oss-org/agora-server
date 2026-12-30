// Signal-ledger retention purge: deletes security events and hourly activity buckets older than their
// configured retention, across ALL projects. Runs outside any request (so getDb() is the shared
// handle) via POST /internal/cron/purge-security-ledger (CRON_SECRET) or
// apps/api/scripts/purge-security-ledger.mjs.
import { sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { env } from "./env.js";

const DAY_MS = 86_400_000;

export async function purgeSecurityLedger(now: Date = new Date()): Promise<{ events: number; activity: number }> {
  const cutoff = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();

  // CTEs so the affected-row count is returned portably (independent of the driver's result shape).
  const count = (rows: unknown) => Number((rows as { n: number }[])[0]?.n ?? 0);
  const events = await getDb().execute(sql`
    with del as (delete from security_events
      where occurred_at < ${cutoff(env.SECURITY_EVENT_RETENTION_DAYS)}::timestamptz returning 1)
    select count(*)::int as n from del`);
  const activity = await getDb().execute(sql`
    with del as (delete from security_activity_hourly
      where hour < ${cutoff(env.SECURITY_ACTIVITY_RETENTION_DAYS)}::timestamptz returning 1)
    select count(*)::int as n from del`);

  return { events: count(events), activity: count(activity) };
}
