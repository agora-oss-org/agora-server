// Whether detection is working for a project: GET /admin/security/status. The lease owner and the alert
// target are never selected or returned.
import { and, desc, eq, sql } from "drizzle-orm";
import { RULE_TITLES, type SecurityDetectorStatus } from "@agora-server/contract";
import { getDb } from "../db/index.js";
import { securityAlertDeliveries, securityDetectorRuns, securityEvents } from "../db/schema/index.js";
import { alertConfigured, getSecurityConfig } from "./security-config.js";
import { ruleAvailability } from "./security-rules/registry.js";
import { isSubjectIp } from "./security-rules/subjects.js";

const RECENT_MS = 24 * 3_600_000;

export async function securityDetectorStatus(projectId: string, now: Date): Promise<SecurityDetectorStatus> {
  const r = securityDetectorRuns;
  const d = securityAlertDeliveries;
  const e = securityEvents;
  const since = new Date(now.getTime() - RECENT_MS).toISOString();
  const config = await getSecurityConfig(projectId);

  const [[run], [delivery], [ledger], rules] = await Promise.all([
    getDb().select({
      lastStartedAt: r.lastStartedAt, lastFinishedAt: r.lastFinishedAt, lastError: r.lastError,
      rulesRun: r.rulesRun, rulesFailed: r.rulesFailed, rowsCapped: r.rowsCapped, leaseExpiresAt: r.leaseExpiresAt,
    }).from(r).where(eq(r.projectId, projectId)).limit(1),
    getDb().select({
      rule: d.rule, status: d.status, attempts: d.attempts, lastError: d.lastError, createdAt: d.createdAt, sentAt: d.sentAt,
    }).from(d).where(eq(d.projectId, projectId)).orderBy(desc(d.createdAt), desc(d.id)).limit(1),
    getDb().select({
      withoutIp: sql<number>`(count(*) filter (where ${e.ip} is null))::int`,
      privateIp: sql<number>`(count(*) filter (where ${e.ip} is not null and not ${isSubjectIp(sql`${e.ip}`)}))::int`,
    }).from(e).where(and(eq(e.projectId, projectId), sql`${e.occurredAt} >= ${since}::timestamptz`)),
    ruleAvailability(projectId, config, now),
  ]);

  return {
    lastStartedAt: run?.lastStartedAt?.toISOString() ?? null,
    lastFinishedAt: run?.lastFinishedAt?.toISOString() ?? null,
    lastError: run?.lastError ?? null,
    rulesRun: run?.rulesRun ?? 0,
    rulesFailed: run?.rulesFailed ?? 0,
    rowsCapped: run?.rowsCapped ?? 0,
    running: !!run?.leaseExpiresAt && run.leaseExpiresAt > now,
    rules: rules.map(({ rule, ...availability }) => ({ rule, title: RULE_TITLES[rule], ...availability })),
    alerts: {
      configured: alertConfigured(config.alert),
      lastDelivery: delivery
        ? { ...delivery, createdAt: delivery.createdAt.toISOString(), sentAt: delivery.sentAt?.toISOString() ?? null }
        : null,
    },
    ledger: { recentRowsWithoutIp: ledger?.withoutIp ?? 0, recentRowsWithPrivateIp: ledger?.privateIp ?? 0 },
  };
}
