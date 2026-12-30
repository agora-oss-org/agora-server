// Security flag row -> API model. Kept out of shape.ts, like the ledger shapers, so flags have no path into
// the member-facing shapers.
import { RULE_TITLES, type SecurityFlag } from "@agora-server/contract";
import type { securityFlags } from "../db/schema/index.js";

export function shapeSecurityFlag(row: typeof securityFlags.$inferSelect): SecurityFlag {
  return {
    id: row.id,
    source: row.source,
    rule: row.rule,
    ruleTitle: RULE_TITLES[row.rule],
    severity: row.severity,
    status: row.status,
    subjectType: row.subjectType,
    subjectValue: row.subjectValue,
    count: row.count,
    peakCount: row.peakCount,
    evidence: row.evidence as Record<string, unknown>,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    alerted: row.alertSeverity !== null,
    alertSeverity: row.alertSeverity,
    dismissedById: row.dismissedById,
    dismissedAt: row.dismissedAt?.toISOString() ?? null,
    suppressUntil: row.suppressUntil?.toISOString() ?? null,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
