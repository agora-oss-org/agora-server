// Signal ledger read API (Agora extension): GET /admin/security/events + /admin/security/activity.
// Project-admin evidence — these shapes carry IPs and attempted sign-in emails and must never be
// embedded in a member-facing response.
import { z } from "zod";

// Copies of @agora/core's SECURITY_EVENT_TYPES / ROUTE_CLASSES (this package cannot depend on core);
// apps/api/src/lib/shape-security.test.ts fails if they drift.
export const SECURITY_EVENT_TYPES = [
  "signup", "signup_rejected", "login", "logout", "oauth_login", "external_login",
  "token_refresh", "token_reuse_detected", "password_change", "password_reset_request",
  "password_reset_complete", "email_verify", "verification_email_request",
  "account_deletion_request", "account_deletion_complete",
] as const;
export const SECURITY_ROUTE_CLASSES = [
  "auth", "oauth", "entities", "comments", "public", "users", "follows", "connections", "spaces",
  "events", "chat", "collections", "db", "app-notifications", "reports", "search", "storage", "admin",
  "steward", "roles", "social", "push-notifications", "match", "secure-chat", "other",
] as const;

export interface SecurityEvent {
  id: string;
  occurredAt: string;
  type: string;
  outcome: "success" | "failure";
  profileId: string | null; // may name an account that no longer exists
  ip: string | null;
  userAgent: string | null; // client-supplied: untrusted text
  deviceId: string | null;
  identifier: string | null; // attempted sign-in email, lower-cased; client-supplied: untrusted text
  service: "api" | "secure-chat";
  detail: Record<string, unknown>;
}

/** Request counters for one hour + account + IP + route class + read/write. */
export interface SecurityActivity {
  hour: string;
  profileId: string | null;
  ip: string | null;
  routeClass: string;
  isWrite: boolean;
  requests: number;
  denied: number;
  notFound: number;
  rateLimited: number;
  errors: number;
}

// Each refinement below rejects a value zod accepts but Postgres errors on.
const ipFilter = z.string().ip().refine((v) => !v.includes("%"), "IPv6 zone ids are not supported");
const identifierFilter = z.string().trim().toLowerCase().min(1).max(320)
  .refine((v) => !v.includes("\0"), "Invalid identifier");
const timeFilter = z.string().datetime()
  .refine((v) => !v.startsWith("0000"), "Invalid datetime")
  .transform((v) => new Date(v).toISOString());

/** `since` is inclusive, `until` exclusive. */
export const securityEventsQuerySchema = z.object({
  type: z.enum(SECURITY_EVENT_TYPES).optional(),
  outcome: z.enum(["success", "failure"]).optional(),
  profileId: z.string().uuid().optional(),
  ip: ipFilter.optional(),
  identifier: identifierFilter.optional(),
  since: timeFilter.optional(),
  until: timeFilter.optional(),
});
export type SecurityEventsQuery = z.infer<typeof securityEventsQuerySchema>;

/** `since` is inclusive, `until` exclusive; both compare against the start of the hour. */
export const securityActivityQuerySchema = z.object({
  profileId: z.string().uuid().optional(),
  ip: ipFilter.optional(),
  routeClass: z.enum(SECURITY_ROUTE_CLASSES).optional(),
  since: timeFilter.optional(),
  until: timeFilter.optional(),
});
export type SecurityActivityQuery = z.infer<typeof securityActivityQuerySchema>;
