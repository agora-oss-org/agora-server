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

/** An address as a number; `address` must already be a valid IPv4 or IPv6 literal. */
function addressBits(address: string): bigint {
  const join = (parts: number[], width: number) => parts.reduce((n, p) => (n << BigInt(width)) | BigInt(p), 0n);
  if (!address.includes(":")) return join(address.split(".").map(Number), 8);
  // A trailing dotted quad is the last two groups.
  const hex = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a, b, c, d) =>
    `${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`);
  const groups = (s: string | undefined) => (s ? s.split(":").filter(Boolean).map((g) => parseInt(g, 16)) : []);
  const [left, right] = hex.split("::");
  const head = groups(left);
  const tail = groups(right);
  return join([...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail], 16);
}

/** A network Postgres takes as `cidr`: it refuses one with address bits set past the prefix. */
function isCidr(value: string): boolean {
  const [address = "", prefix = "", ...rest] = value.split("/");
  if (rest.length || !/^(0|[1-9]\d{0,2})$/.test(prefix) || !ipFilter.safeParse(address).success) return false;
  const width = address.includes(":") ? 128 : 32;
  const length = Number(prefix);
  if (length > width) return false;
  return (addressBits(address) & ((1n << BigInt(width - length)) - 1n)) === 0n;
}

const ipRangeFilter = z.string().refine(isCidr, "Expected a network such as 10.0.0.0/8 or 2001:db8::/32");

// Read by readPagination, which clamps them; listed so the strict schemas let them through.
const pageParams = { page: z.string().optional(), limit: z.string().optional() };

/** `since` is inclusive, `until` exclusive. */
export const securityEventsQuerySchema = z.object({
  type: z.enum(SECURITY_EVENT_TYPES).optional(),
  outcome: z.enum(["success", "failure"]).optional(),
  profileId: z.string().uuid().optional(),
  ip: ipFilter.optional(),
  ipRange: ipRangeFilter.optional(),
  identifier: identifierFilter.optional(),
  since: timeFilter.optional(),
  until: timeFilter.optional(),
  ...pageParams,
}).strict();
export type SecurityEventsQuery = z.infer<typeof securityEventsQuerySchema>;

/** `since` is inclusive, `until` exclusive; both compare against the start of the hour. */
export const securityActivityQuerySchema = z.object({
  profileId: z.string().uuid().optional(),
  ip: ipFilter.optional(),
  ipRange: ipRangeFilter.optional(),
  routeClass: z.enum(SECURITY_ROUTE_CLASSES).optional(),
  since: timeFilter.optional(),
  until: timeFilter.optional(),
  ...pageParams,
}).strict();
export type SecurityActivityQuery = z.infer<typeof securityActivityQuerySchema>;
