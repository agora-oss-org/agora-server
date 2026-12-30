// Signal ledger (migration 0067): security events + hourly activity counters. `profile_id` has NO
// foreign key on purpose — ledger rows must survive account deletion. The CHECK constraints
// (event_type / outcome / service) and the RLS deny-all live in the migration.
import { sql } from "drizzle-orm";
import {
  pgTable, uuid, text, bigint, boolean, jsonb, timestamp, index, uniqueIndex, customType,
} from "drizzle-orm/pg-core";
import { projects } from "./projects.js";

const inet = customType<{ data: string; driverData: string }>({
  dataType: () => "inet",
});

/** Every recordable event. Must match the migration's `security_events_event_type_chk` exactly. */
export const SECURITY_EVENT_TYPES = [
  "signup", "signup_rejected", "login", "logout", "oauth_login", "external_login",
  "token_refresh", "token_reuse_detected", "password_change", "password_reset_request",
  "password_reset_complete", "email_verify", "verification_email_request",
  "account_deletion_request", "account_deletion_complete",
] as const;

export const securityEvents = pgTable("security_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).defaultNow().notNull(),
  eventType: text("event_type", { enum: SECURITY_EVENT_TYPES }).notNull(),
  outcome: text("outcome", { enum: ["success", "failure"] }).notNull(),
  profileId: uuid("profile_id"),
  ip: inet("ip"),
  userAgent: text("user_agent"),
  deviceId: text("device_id"),
  identifier: text("identifier"),
  service: text("service", { enum: ["api", "secure-chat"] }).notNull(),
  detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
}, (t) => [
  index("security_events_time_idx").on(t.projectId, t.occurredAt.desc()),
  index("security_events_profile_idx").on(t.projectId, t.profileId, t.occurredAt.desc()),
  index("security_events_ip_idx").on(t.projectId, t.ip, t.occurredAt.desc()),
  index("security_events_identifier_idx")
    .on(t.projectId, t.identifier, t.occurredAt.desc())
    .where(sql`${t.identifier} is not null`),
]);

const counter = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);

export const securityActivityHourly = pgTable("security_activity_hourly", {
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  hour: timestamp("hour", { withTimezone: true }).notNull(),
  profileId: uuid("profile_id"),
  ip: inet("ip"),
  routeClass: text("route_class").notNull(),
  isWrite: boolean("is_write").notNull(),
  requests: counter("requests"),
  denied: counter("denied"),
  notFound: counter("not_found"),
  rateLimited: counter("rate_limited"),
  errors: counter("errors"),
}, (t) => [
  // The migration creates this NULLS NOT DISTINCT (not expressible on a Drizzle index), so that
  // rows with a null profile_id / ip still conflict and merge.
  uniqueIndex("security_activity_hourly_key")
    .on(t.projectId, t.hour, t.profileId, t.ip, t.routeClass, t.isWrite),
  index("security_activity_hourly_profile_idx").on(t.projectId, t.profileId, t.hour.desc()),
  index("security_activity_hourly_ip_idx").on(t.projectId, t.ip, t.hour.desc()),
]);
