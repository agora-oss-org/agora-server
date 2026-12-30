// Security alerts: tells a project's configured target about its new medium and high flags, at most one
// alert per rule per run and per cooldown. Called by the checker (lib/security-detector.ts) once a
// project's lease is released, so two runs can be in here at once. Every step is therefore claimed in the
// database first: a flag by its `alert_severity`, a send attempt by its delivery row. No request is made
// inside a transaction.
//
// Delivery is at least once: a process that dies between a send and recording it leaves a delivery that
// the next run sends again.
//
// This is the one place where ledger data (IPs, emails) leaves the system. Nothing here logs a subject, the
// target's URL or its credentials at any level. The target check (assertAlertTargetAllowed) logs a failed
// lookup at debug, and that error names the target's host.
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type {
  AlertFailureReason, ResolvedSecurityConfig, SecurityAlertConfig, SecurityAlertTestResult, SecurityRuleKey,
} from "@agora-server/contract";
import { getDb } from "../db/index.js";
import { securityAlertDeliveries, securityFlags } from "../db/schema/index.js";
import { ApiError } from "../http/errors.js";
import { clockFrom } from "./clock.js";
import { env } from "./env.js";
import { logger } from "./logger.js";
import { ALERT_FLAG_LIMIT, buildAlertRequest, type SecurityAlert } from "./security-alert-formats.js";
import { alertConfigured, assertAlertTargetAllowed, getSecurityConfig } from "./security-config.js";
import { highestSeverity, severityRank } from "./security-severity.js";
import { safePost, SafePostError, untilAborted } from "./ssrf.js";

const MAX_ATTEMPTS = 5;
/** Least time between two attempts at one delivery. Must exceed what one attempt can take, or a second
 *  run could take over a delivery that is still being sent. */
const RETRY_AFTER_MS = 60_000;
/** Limit for the target check, and again for the request. */
const SEND_TIMEOUT_MS = 5000;
/** A slow target must not hold up the sweep's other projects: past this, what is left waits for the next run. */
const RUN_BUDGET_MS = 20_000;
const FLAGS_GONE = "flags no longer exist";

type Clock = () => Date;
type ConfiguredAlert = SecurityAlertConfig & { url: string };

const configuredAlert = (config: ResolvedSecurityConfig): ConfiguredAlert | null =>
  alertConfigured(config.alert) ? (config.alert as ConfiguredAlert) : null;

/** Open medium and high flags that no alert has covered at their present severity. */
const needsAlert = (projectId: string) => and(
  eq(securityFlags.projectId, projectId),
  eq(securityFlags.status, "open"),
  inArray(securityFlags.severity, ["medium", "high"]),
  or(
    isNull(securityFlags.alertSeverity),
    gt(severityRank(sql`${securityFlags.severity}`), severityRank(sql`${securityFlags.alertSeverity}`)),
  ),
);

/** Sends the project's outstanding alerts: first those that failed before, then one for each rule with
 *  flags to report. Without a configured target it does nothing, and the flags wait. `budgetMs` is for
 *  tests. */
export async function sendAlertsForProject(
  projectId: string, now: Date, { budgetMs = RUN_BUDGET_MS }: { budgetMs?: number } = {},
): Promise<void> {
  const config = await getSecurityConfig(projectId);
  const target = configuredAlert(config);
  if (!target) return;
  const clock = clockFrom(now);
  const outOfTime = () => clock().getTime() - now.getTime() > budgetMs;

  const d = securityAlertDeliveries;
  // A run that died during the last attempt left these pending, and no attempt is left to settle them.
  await getDb().update(d).set({ status: "failed", lastError: "timed out", updatedAt: now })
    .where(and(
      eq(d.projectId, projectId), eq(d.status, "pending"), gte(d.attempts, MAX_ATTEMPTS),
      lte(d.updatedAt, new Date(now.getTime() - RETRY_AFTER_MS)),
    ));

  const outstanding = await getDb().select({ id: d.id }).from(d)
    .where(and(eq(d.projectId, projectId), inArray(d.status, ["pending", "failed"]), lt(d.attempts, MAX_ATTEMPTS)))
    .orderBy(asc(d.createdAt), asc(d.id));
  for (const { id } of outstanding) {
    if (outOfTime()) return;
    await attemptDelivery(projectId, id, target, clock);
  }

  const rules = await getDb().selectDistinct({ rule: securityFlags.rule }).from(securityFlags)
    .where(needsAlert(projectId)).orderBy(asc(securityFlags.rule));
  for (const { rule } of rules) {
    if (outOfTime()) return;
    const id = await claimFlags(projectId, rule, config, clock());
    if (id) await attemptDelivery(projectId, id, target, clock);
  }
}

/** Marks the rule's flags as alerted and records the delivery that will tell of them, in one transaction.
 *  Null when the rule is in its cooldown or another run took the flags. */
async function claimFlags(
  projectId: string, rule: SecurityRuleKey, config: ResolvedSecurityConfig, now: Date,
): Promise<string | null> {
  const d = securityAlertDeliveries;
  return getDb().transaction(async (tx) => {
    // Held until commit, so a run that waited here sees the winner's delivery in its cooldown check. A
    // transaction-level lock works through a transaction pooler.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`security-alerts:${projectId}`}, 0))`);

    const cooldownStart = new Date(now.getTime() - config.alertCooldownMinutes * 60_000);
    const [recent] = await tx.select({ id: d.id }).from(d)
      .where(and(eq(d.projectId, projectId), eq(d.rule, rule), gt(d.createdAt, cooldownStart))).limit(1);
    if (recent) return null;

    const flags = await tx.update(securityFlags).set({ alertSeverity: sql`${securityFlags.severity}`, updatedAt: now })
      .where(and(needsAlert(projectId), eq(securityFlags.rule, rule)))
      .returning({ id: securityFlags.id, severity: securityFlags.severity });
    if (flags.length === 0) return null;

    const [delivery] = await tx.insert(d).values({
      projectId, rule, severity: highestSeverity(flags.map((f) => f.severity)), format: config.alert.format,
      flagCount: flags.length, flagIds: flags.map((f) => f.id), createdAt: now, updatedAt: now,
    }).returning({ id: d.id });
    return delivery!.id;
  });
}

/** Makes one attempt at a delivery, unless it is done, used up, or was attempted a moment ago. */
async function attemptDelivery(projectId: string, id: string, target: ConfiguredAlert, clock: Clock): Promise<void> {
  const d = securityAlertDeliveries;
  const thisDelivery = and(eq(d.id, id), eq(d.projectId, projectId));
  const now = clock();
  const [claimed] = await getDb().update(d)
    .set({ attempts: sql`${d.attempts} + 1`, format: target.format, updatedAt: now })
    .where(and(
      thisDelivery,
      inArray(d.status, ["pending", "failed"]),
      lt(d.attempts, MAX_ATTEMPTS),
      or(eq(d.attempts, 0), lte(d.updatedAt, new Date(now.getTime() - RETRY_AFTER_MS))),
    ))
    .returning({ rule: d.rule, severity: d.severity, attempts: d.attempts });
  if (!claimed) return;

  const { flags, flagCount } = await loadFlags(projectId, id);
  if (flagCount === 0) {
    // Nothing left to say: use up the attempts so no run picks it up again.
    await getDb().update(d).set({ status: "failed", lastError: FLAGS_GONE, attempts: MAX_ATTEMPTS, updatedAt: clock() })
      .where(thisDelivery);
    return;
  }

  const { rule, severity } = claimed;
  const failure = await send(target, { projectId, rule, severity, flagCount, flags, sentAt: clock() });
  if (failure === null) {
    const sentAt = clock();
    await getDb().update(d).set({ status: "sent", lastError: null, sentAt, updatedAt: sentAt }).where(thisDelivery);
    return;
  }
  // Only while this is still the latest attempt, so a late failure can't undo a later success.
  await getDb().update(d).set({ status: "failed", lastError: failure, updatedAt: clock() })
    .where(and(thisDelivery, eq(d.attempts, claimed.attempts), ne(d.status, "sent")));
}

/** The delivery's flags that still exist: how many, and the ones to list, the most severe first. */
async function loadFlags(projectId: string, deliveryId: string) {
  const f = securityFlags;
  const rows = await getDb()
    .select({
      id: f.id, subjectType: f.subjectType, subjectValue: f.subjectValue, count: f.count,
      firstSeenAt: f.firstSeenAt, lastSeenAt: f.lastSeenAt, total: sql<number>`(count(*) over ())::int`,
    })
    .from(f)
    .where(and(eq(f.projectId, projectId), sql`${f.id} in (
      select unnest(d.flag_ids) from ${securityAlertDeliveries} d
      where d.id = ${deliveryId}::uuid and d.project_id = ${projectId}::uuid)`))
    .orderBy(desc(severityRank(sql`${f.severity}`)), asc(f.firstSeenAt), asc(f.id))
    .limit(ALERT_FLAG_LIMIT);
  return { flags: rows.map(({ total: _total, ...flag }) => flag), flagCount: rows[0]?.total ?? 0 };
}

/** Checks the target and makes the request. Null when it was accepted, else why not. */
async function send(target: ConfiguredAlert, alert: SecurityAlert): Promise<AlertFailureReason | null> {
  const failure = await post(target, alert);
  if (failure !== null) {
    logger.error("sending a security alert failed");
    logger.debug({ projectId: alert.projectId, rule: alert.rule, reason: failure }, "sending a security alert failed");
  }
  return failure;
}

async function post(target: ConfiguredAlert, alert: SecurityAlert): Promise<AlertFailureReason | null> {
  const allowPrivate = env.SECURITY_ALERT_ALLOW_PRIVATE_TARGETS;
  try {
    // Checked when it was saved too, but the name may resolve elsewhere by now and the switch may have
    // changed. safePost checks once more; between its lookup and fetch's own a DNS-rebinding window remains
    // (see lib/ssrf.ts).
    await untilAborted(AbortSignal.timeout(SEND_TIMEOUT_MS), assertAlertTargetAllowed(target.url, { allowPrivate }));
    const { url, headers, body } = buildAlertRequest(target.format, alert, target);
    const { status } = await safePost(url, { headers, body }, { allowPrivate, timeoutMs: SEND_TIMEOUT_MS });
    if (status >= 200 && status < 300) return null;
    if (status >= 300 && status < 400) return "redirect not followed";
    return status < 500 ? "http 4xx" : "http 5xx";
  } catch (err) {
    if (err instanceof ApiError) return "target refused";
    if (!(err instanceof SafePostError)) throw err;
    return ({ refused: "target refused", timeout: "timed out", network: "connection failed" } as const)[err.kind];
  }
}

/** Sends a sample alert, marked as a test, to the configured target. Records no delivery. */
export async function sendTestAlert(projectId: string): Promise<SecurityAlertTestResult> {
  const target = configuredAlert(await getSecurityConfig(projectId));
  if (!target) return { status: "not-configured" };
  const now = new Date();
  const failure = await send(target, {
    projectId, rule: "login_guessing_source", severity: "high", flagCount: 1, sentAt: now, test: true,
    flags: [{
      id: "00000000-0000-0000-0000-000000000000", subjectType: "ip", subjectValue: "203.0.113.7", count: 12,
      firstSeenAt: now, lastSeenAt: now,
    }],
  });
  return failure === null ? { status: "sent" } : { status: "failed", reason: failure };
}
