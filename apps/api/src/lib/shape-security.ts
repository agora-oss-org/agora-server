// Signal-ledger row -> API model shapers. Kept out of shape.ts so ledger values have no path into the
// member-facing shapers.
import type { SecurityActivity, SecurityEvent } from "@agora-server/contract";
import type { securityActivityHourly, securityEvents } from "../db/schema/index.js";

export function shapeSecurityEvent(row: typeof securityEvents.$inferSelect): SecurityEvent {
  return {
    id: row.id,
    occurredAt: row.occurredAt.toISOString(),
    type: row.eventType,
    outcome: row.outcome,
    profileId: row.profileId,
    ip: row.ip,
    userAgent: row.userAgent,
    deviceId: row.deviceId,
    identifier: row.identifier,
    service: row.service,
    detail: row.detail as Record<string, unknown>,
  };
}

export function shapeSecurityActivity(row: typeof securityActivityHourly.$inferSelect): SecurityActivity {
  return {
    hour: row.hour.toISOString(),
    profileId: row.profileId,
    ip: row.ip,
    routeClass: row.routeClass,
    isWrite: row.isWrite,
    requests: row.requests,
    denied: row.denied,
    notFound: row.notFound,
    rateLimited: row.rateLimited,
    errors: row.errors,
  };
}
