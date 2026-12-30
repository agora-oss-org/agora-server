// The rules that read `security_activity_hourly`, for the current and the previous clock hour, each hour
// judged alone. Staff are never matched. Like the event rules they are pinned to the project, bounded and
// silent. Meaning and thresholds: the detection design spec, "Rules".
import { sql, type SQL } from "drizzle-orm";
import type { SecurityRuleConfig } from "@agora-server/contract";
import { getDb } from "../../db/index.js";
import { env } from "../env.js";
import { buildEvidence, sampleOf } from "./evidence.js";
import { loadStaffIds } from "./staff.js";
import { ipGroupExpr, ipSubject, isSubjectIp, profileSubject } from "./subjects.js";
import type { Rule, RuleContext, RuleMatch } from "./types.js";

const HOUR_MS = 3_600_000;

/** The current and the previous clock hour, as ISO times. */
function judgedHours(now: Date): string[] {
  const current = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  return [current, current - HOUR_MS].map((ms) => new Date(ms).toISOString());
}

// Drizzle renders a JS array as a parenthesised list, not an array literal: bind each value.
const inHours = (hours: string[]): SQL =>
  sql`a.hour in (${sql.join(hours.map((h) => sql`${h}::timestamptz`), sql`, `)})`;

const IP = sql`a.ip`;
/** The account's addresses that could be a subject, named as subjects are. Null for an anonymous one. */
const SAMPLE_IPS = sampleOf(sql`case when a.profile_id is not null and ${isSubjectIp(IP)} then ${ipGroupExpr(IP)} end`);

type HourRow = { subject: string; isAccount: boolean; hour: string; count: number };

/** Runs `perHour`, which selects one `HourRow` per subject and hour (any other column is evidence), and
 *  returns each subject's largest hour. Staff can't be told apart in SQL (operators are an env list), so
 *  they are removed afterwards; when that leaves a full page short, the query runs again without them, so
 *  staff never take a place from anyone else. Each repeat excludes at least one more staff account. */
async function matchesOf(
  { projectId, limit }: RuleContext,
  key: Rule["key"],
  settings: Record<string, number>,
  perHour: (notStaff: SQL) => SQL,
): Promise<RuleMatch[]> {
  const staff = new Set<string>();
  for (;;) {
    const notStaff = staff.size === 0 ? sql`true` : sql`(a.profile_id is null
      or a.profile_id not in (${sql.join([...staff].map((id) => sql`${id}::uuid`), sql`, `)}))`;
    const rows = await getDb().execute<HourRow>(sql`
      select * from (
        select distinct on (h."isAccount", h."subject") h.* from (${perHour(notStaff)}) h
        order by h."isAccount", h."subject", h."count" desc, h."hour" desc
      ) best
      order by "count" desc, "subject"
      limit ${limit}::int`);

    const found = await loadStaffIds(projectId, rows.filter((r) => r.isAccount).map((r) => r.subject));
    if (found.size > 0 && rows.length === limit) {
      for (const id of found) staff.add(id);
      continue;
    }
    return rows.filter((r) => !(r.isAccount && found.has(r.subject)))
      .map(({ subject, isAccount, hour, count, ...measured }) => ({
        ...(isAccount ? profileSubject(subject) : ipSubject(subject)),
        count,
        evidence: buildEvidence(key, { hour: new Date(hour).toISOString(), ...settings, ...measured }),
      }));
  }
}

// Search is a POST, but reads. A row's refused requests are taken off first: a client looping on 401s
// is not a scraper.
const IS_READ = sql`(not a.is_write or a.route_class = 'search')`;
const SUCCESSFUL = sql`greatest(a.requests - a.denied - a.rate_limited, 0)`;
const READS = sql`coalesce(sum(${SUCCESSFUL}) filter (where ${IS_READ}), 0)`;
const WRITES = sql`coalesce(sum(${SUCCESSFUL}) filter (where not ${IS_READ}), 0)`;

const scraperReads: Rule = {
  key: "scraper_reads",
  source: "ledger",
  run(ctx) {
    const { reads, maxWriteRatio } = ctx.config.rules.scraper_reads;
    return matchesOf(ctx, "scraper_reads", { minReads: reads, maxWriteRatio }, (notStaff) => sql`
      select a.profile_id is not null as "isAccount", coalesce(a.profile_id::text, ${ipGroupExpr(IP)}) as "subject",
        a.hour as "hour", ${READS}::int as "count", ${READS}::int as "reads", ${WRITES}::int as "writes",
        ${SAMPLE_IPS} as "sampleIps"
      from security_activity_hourly a
      where a.project_id = ${ctx.projectId}::uuid and ${inHours(judgedHours(ctx.now))}
        and (a.profile_id is not null or ${isSubjectIp(IP)}) and ${notStaff}
      group by 1, 2, 3
      having ${READS} >= ${reads}::int and ${WRITES} < ${maxWriteRatio}::numeric * (${READS} + ${WRITES})`);
  },
};

/** The dormant period of a judged hour ends this long before it, so that a burst may build up. */
const DORMANT_GAP_HOURS = 24;

type DormantCoverage = { hours: string[]; reason?: "ledger-too-young" | "retention-too-short" };

/** The judged hours whose dormant period the project's ledger covers, or why there is none. Without
 *  this every account would look dormant until the ledger is old enough. */
export async function dormantCoverage(
  projectId: string, { dormantDays }: SecurityRuleConfig<"dormant_burst">, now: Date,
): Promise<DormantCoverage> {
  if (env.SECURITY_ACTIVITY_RETENTION_DAYS < dormantDays + DORMANT_GAP_HOURS / 24) {
    return { hours: [], reason: "retention-too-short" };
  }
  const [row] = await getDb().execute<{ oldest: string | null }>(sql`
    select min(a.hour) as "oldest" from security_activity_hourly a where a.project_id = ${projectId}::uuid`);
  const oldest = row?.oldest ? new Date(row.oldest).getTime() : Infinity;
  const periodMs = (dormantDays * 24 + DORMANT_GAP_HOURS) * HOUR_MS;
  const hours = judgedHours(now).filter((hour) => oldest <= Date.parse(hour) - periodMs);
  return hours.length > 0 ? { hours } : { hours, reason: "ledger-too-young" };
}

const dormantBurst: Rule = {
  key: "dormant_burst",
  source: "ledger",
  async run(ctx) {
    const rule = ctx.config.rules.dormant_burst;
    const { hours } = await dormantCoverage(ctx.projectId, rule, ctx.now);
    if (hours.length === 0) return [];
    // In hours: a "day" would follow the database session's daylight saving.
    const period = sql`make_interval(hours => ${rule.dormantDays * 24}::int)`;
    const periodEnd = sql`b.hour - make_interval(hours => ${DORMANT_GAP_HOURS}::int)`;
    return matchesOf(ctx, "dormant_burst", { dormantDays: rule.dormantDays, minRequests: rule.requests }, (notStaff) => sql`
      select true as "isAccount", b.profile_id::text as "subject", b.hour as "hour",
        b.requests as "count", b.requests as "requests", b."sampleIps"
      from (
        select a.profile_id, a.hour, sum(a.requests)::int as requests, ${SAMPLE_IPS} as "sampleIps"
        from security_activity_hourly a
        where a.project_id = ${ctx.projectId}::uuid and ${inHours(hours)} and a.profile_id is not null and ${notStaff}
        group by a.profile_id, a.hour
        having sum(a.requests) >= ${rule.requests}::int
      ) b
      where exists (
          select 1 from profiles p
          where p.project_id = ${ctx.projectId}::uuid and p.id = b.profile_id and p.created_at < b.hour - ${period})
        and not exists (
          select 1 from security_activity_hourly h
          where h.project_id = ${ctx.projectId}::uuid and h.profile_id = b.profile_id
            and h.hour >= ${periodEnd} - ${period} and h.hour < ${periodEnd})`);
  },
};

export const ACTIVITY_RULES: readonly Rule[] = [scraperReads, dormantBurst];
