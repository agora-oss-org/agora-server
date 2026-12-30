// The security checker: runs each project's detection rules over the signal ledger and keeps
// `security_flags` in step with what they match. Invoked every 2 minutes by
// POST /internal/cron/security-detect and the standalone scripts/security-detect.mjs.
// Nothing here relies on session state, which a transaction pooler doesn't keep: runs are kept apart by
// a lease row, not an advisory lock, and each rule's timeout is local to its transaction.
// `info`/`error` lines never name a subject.
import { randomUUID } from "node:crypto";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { FLAG_SEVERITIES, type FlagSeverity, type ResolvedSecurityConfig, type SecurityRuleKey } from "@agora-server/contract";
import { getDb, resolveDbFor, runWithDb } from "../db/index.js";
import { projects, securityDetectorRuns, securityFlags } from "../db/schema/index.js";
import { logger } from "./logger.js";
import { sendAlertsForProject } from "./security-alerts.js";
import { getSecurityConfig } from "./security-config.js";
import { runnableRules } from "./security-rules/registry.js";
import type { Rule, RuleContext, RuleMatch } from "./security-rules/types.js";
import { securityFlagsRaisedTotal, securityRuleFailuresTotal } from "./telemetry.js";

const LEASE_MS = 5 * 60_000;
const EXPIRE_AFTER_MS = 24 * 3_600_000;
/** Most subjects one rule may flag per run. */
const SUBJECT_LIMIT = 200;
/** Applies to each statement of a rule. */
const RULE_STATEMENT_TIMEOUT = "10s";

export type ProjectDetection = {
  /** Another run holds the project's lease; nothing was done. */
  skipped: boolean;
  /** New flags only, not updates of open ones. */
  flagsRaised: number;
  /** Rules attempted, the failed ones included. */
  rulesRun: number;
  rulesFailed: number;
  /** Rules that hit SUBJECT_LIMIT, so there may be more subjects than were flagged. */
  rowsCapped: number;
};

/** A clock that reads `now` at this moment and runs on from there. */
function clockFrom(now: Date): () => Date {
  const began = performance.now();
  return () => new Date(now.getTime() + performance.now() - began);
}

/** Checks every project, each at the time the sweep reaches it: on the sweep's start time a slow sweep
 *  would take leases that have already expired and overwrite newer results. One that fails is logged and
 *  doesn't stop the others. `projects` counts all of them, skipped and failed ones included. `rulesFor` is
 *  for tests. */
export async function runSecurityDetection(
  now: Date = new Date(),
  rulesFor: (config: ResolvedSecurityConfig) => readonly Rule[] = runnableRules,
): Promise<{ projects: number; flagsRaised: number; rulesFailed: number }> {
  const clock = clockFrom(now);
  const rows = await getDb().select({ id: projects.id }).from(projects);
  const totals = { projects: rows.length, flagsRaised: 0, rulesFailed: 0 };
  for (const { id } of rows) {
    try {
      const result = await runWithDb(await resolveDbFor(id), () => detectProject(id, clock(), rulesFor));
      totals.flagsRaised += result.flagsRaised;
      totals.rulesFailed += result.rulesFailed;
    } catch (err) {
      logger.error("security detection failed for a project");
      logger.debug({ err, projectId: id }, "security detection failed for a project");
    }
  }
  return totals;
}

/** Checks one project, on the ambient DB handle. Everything is judged and stamped at `now`, except the
 *  finish time. `rulesFor` is for tests. */
export async function detectProject(
  projectId: string,
  now: Date,
  rulesFor: (config: ResolvedSecurityConfig) => readonly Rule[] = runnableRules,
): Promise<ProjectDetection> {
  const result: ProjectDetection = { skipped: false, flagsRaised: 0, rulesRun: 0, rulesFailed: 0, rowsCapped: 0 };
  const clock = clockFrom(now);
  const owner = randomUUID();
  if (!(await takeLease(projectId, owner, now))) return { ...result, skipped: true };

  try {
    const config = await getSecurityConfig(projectId);
    const failed: SecurityRuleKey[] = [];
    for (const rule of rulesFor(config)) {
      result.rulesRun += 1;
      try {
        const matches = await runRule(rule, { projectId, now, config, limit: SUBJECT_LIMIT });
        if (matches.length === SUBJECT_LIMIT) result.rowsCapped += 1;
        const { severity } = config.rules[rule.key];
        for (const match of matches) {
          if (!(await recordMatch(projectId, rule, severity, match, now))) continue;
          result.flagsRaised += 1;
          securityFlagsRaisedTotal.add(1, { rule: rule.key, severity });
        }
      } catch (err) {
        failed.push(rule.key);
        result.rulesFailed += 1;
        securityRuleFailuresTotal.add(1, { rule: rule.key });
        logger.error(`security rule failed: ${rule.key}`);
        logger.debug({ err, rule: rule.key }, "security rule failed");
      }
    }
    await expireFlags(projectId, now);
    const finishedAt = clock();
    await releaseLease(projectId, owner, {
      lastFinishedAt: finishedAt, lastError: failedRulesMessage(failed),
      rulesRun: result.rulesRun, rulesFailed: result.rulesFailed, rowsCapped: result.rowsCapped, updatedAt: finishedAt,
    });
  } catch (err) {
    await releaseLease(projectId, owner, { lastError: "the run stopped before it finished", updatedAt: clock() })
      .catch((releaseErr: unknown) => logger.debug({ err: releaseErr }, "releasing the detection lease failed"));
    throw err;
  }

  try {
    await sendAlertsForProject(projectId, now);
  } catch (err) {
    logger.error("sending security alerts failed");
    logger.debug({ err, projectId }, "sending security alerts failed");
  }
  return result;
}

/** What the health row says about failed rules: their keys, never an error's text. */
export function failedRulesMessage(failed: readonly SecurityRuleKey[]): string | null {
  if (failed.length === 0) return null;
  return `${failed.length} ${failed.length === 1 ? "rule" : "rules"} failed: ${failed.join(", ")}`;
}

/** Takes the project's lease if it is free or expired, in one statement. */
async function takeLease(projectId: string, owner: string, now: Date): Promise<boolean> {
  const lease = {
    leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), lastStartedAt: now, updatedAt: now,
  };
  const taken = await getDb().insert(securityDetectorRuns).values({ projectId, ...lease })
    .onConflictDoUpdate({
      target: securityDetectorRuns.projectId,
      set: lease,
      setWhere: or(isNull(securityDetectorRuns.leaseExpiresAt), lte(securityDetectorRuns.leaseExpiresAt, now)),
    })
    .returning({ projectId: securityDetectorRuns.projectId });
  return taken.length > 0;
}

/** Records how the run went and frees the lease. Does neither when a later run has taken it over: the
 *  row is that run's now. */
async function releaseLease(
  projectId: string, owner: string, health: Partial<typeof securityDetectorRuns.$inferInsert>,
): Promise<void> {
  await getDb().update(securityDetectorRuns).set({ ...health, leaseOwner: null, leaseExpiresAt: null })
    .where(and(eq(securityDetectorRuns.projectId, projectId), eq(securityDetectorRuns.leaseOwner, owner)));
}

/** Runs one rule in a transaction of its own; the rule's `getDb()` is that transaction. */
function runRule(rule: Rule, ctx: RuleContext): Promise<RuleMatch[]> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = ${sql.raw(`'${RULE_STATEMENT_TIMEOUT}'`)}`);
    return runWithDb(tx, () => rule.run(ctx));
  });
}

/** SQL for a severity's rank, lowest first. */
const severityRank = (severity: ReturnType<typeof sql>) =>
  sql`array_position(array[${sql.join(FLAG_SEVERITIES.map((s) => sql`${s}::text`), sql`, `)}], ${severity})`;

/** Raises a flag for the match, or updates the open one. Does nothing while a dismissal of the same
 *  subject holds. One statement, so overlapping runs can't raise two. True when a new flag was raised. */
async function recordMatch(
  projectId: string, rule: Rule, severity: FlagSeverity, match: RuleMatch, now: Date,
): Promise<boolean> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const f = securityFlags;
  // An inserted row has no xmax; one that ON CONFLICT updated carries its lock.
  const rows = await getDb().execute<{ inserted: boolean }>(sql`
    insert into ${f} (project_id, source, rule, severity, status, subject_type, subject_value,
      count, peak_count, evidence, first_seen_at, last_seen_at, created_at, updated_at)
    select ${projectId}::uuid, ${rule.source}::text, ${rule.key}::text, ${severity}::text, 'open',
      ${match.subjectType}::text, ${match.subjectValue}::text, ${match.count}::int, ${match.count}::int,
      ${JSON.stringify(match.evidence)}::jsonb, ${at}, ${at}, ${at}, ${at}
    where not exists (
      select 1 from ${f} d
      where d.project_id = ${projectId}::uuid and d.rule = ${rule.key}::text and d.status = 'dismissed'
        and d.subject_type = ${match.subjectType}::text and d.subject_value = ${match.subjectValue}::text
        and d.suppress_until > ${at})
    on conflict (project_id, rule, subject_type, subject_value) where status = 'open' do update set
      count = excluded.count,
      peak_count = greatest(${f.peakCount}, excluded.count),
      evidence = excluded.evidence,
      severity = case when ${severityRank(sql`excluded.severity`)} > ${severityRank(sql`${f.severity}`)}
        then excluded.severity else ${f.severity} end,
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
    returning (xmax = 0) as "inserted"`);
  return rows[0]?.inserted === true;
}

/** Expires the project's open flags that nothing has matched for a day, whatever their rule's state. */
async function expireFlags(projectId: string, now: Date): Promise<void> {
  await getDb().update(securityFlags).set({ status: "expired", updatedAt: now })
    .where(and(
      eq(securityFlags.projectId, projectId),
      eq(securityFlags.status, "open"),
      lte(securityFlags.lastSeenAt, new Date(now.getTime() - EXPIRE_AFTER_MS)),
    ));
}
