// Signal-ledger retention purge: deletes security events and hourly activity buckets older than their
// configured retention, and with the events the flags and alert deliveries drawn from them, across ALL
// projects. Runs outside any request (so getDb() is the shared
// handle) via POST /internal/cron/purge-security-ledger (CRON_SECRET) or
// apps/api/scripts/purge-security-ledger.mjs.
import { sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { env } from "./env.js";

const DAY_MS = 86_400_000;

export type SecurityLedgerPurge = { events: number; activity: number; flags: number; deliveries: number };

export async function purgeSecurityLedger(now: Date = new Date()): Promise<SecurityLedgerPurge> {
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
  // Whatever their status: a stopped checker never closes its open flags, and they hold IPs and emails too.
  const flags = await getDb().execute(sql`
    with del as (delete from security_flags
      where last_seen_at < ${cutoff(env.SECURITY_EVENT_RETENTION_DAYS)}::timestamptz returning 1)
    select count(*)::int as n from del`);
  const deliveries = await getDb().execute(sql`
    with del as (delete from security_alert_deliveries
      where created_at < ${cutoff(env.SECURITY_EVENT_RETENTION_DAYS)}::timestamptz returning 1)
    select count(*)::int as n from del`);

  return { events: count(events), activity: count(activity), flags: count(flags), deliveries: count(deliveries) };
}
