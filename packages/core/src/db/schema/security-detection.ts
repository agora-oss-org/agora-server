// Security detection (migration 0078): flags raised by the rules, the checker's per-project run row and
// the alert deliveries. The CHECK constraints and the RLS deny-all live in the migration.
import { sql } from "drizzle-orm";
import { pgTable, uuid, text, integer, jsonb, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { ALERT_DELIVERY_STATUSES, ALERT_FORMATS, FLAG_SEVERITIES, FLAG_STATUSES, FLAG_SUBJECT_TYPES, SECURITY_RULES } from "@agora-server/contract";
import { profiles, projects } from "./projects.js";

const at = (name: string) => timestamp(name, { withTimezone: true });
const projectRef = () => uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" });

export const securityFlags = pgTable("security_flags", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: projectRef(),
  /** "ledger" for every rule today; "content", "graph" and "reports" are reserved. */
  source: text("source").notNull().default("ledger"),
  rule: text("rule", { enum: SECURITY_RULES }).notNull(),
  severity: text("severity", { enum: FLAG_SEVERITIES }).notNull(),
  status: text("status", { enum: FLAG_STATUSES }).notNull().default("open"),
  subjectType: text("subject_type", { enum: FLAG_SUBJECT_TYPES }).notNull(),
  subjectValue: text("subject_value").notNull(),
  count: integer("count").notNull(),
  peakCount: integer("peak_count").notNull(),
  evidence: jsonb("evidence").notNull().default(sql`'{}'::jsonb`),
  firstSeenAt: at("first_seen_at").defaultNow().notNull(),
  lastSeenAt: at("last_seen_at").defaultNow().notNull(),
  /** The severity this flag was last included in an alert at; null = not yet alerted. */
  alertSeverity: text("alert_severity", { enum: FLAG_SEVERITIES }),
  dismissedById: uuid("dismissed_by_id").references(() => profiles.id, { onDelete: "set null" }),
  dismissedAt: at("dismissed_at"),
  suppressUntil: at("suppress_until"),
  note: text("note"),
  createdAt: at("created_at").defaultNow().notNull(),
  updatedAt: at("updated_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("security_flags_open_subject_key")
    .on(t.projectId, t.rule, t.subjectType, t.subjectValue)
    .where(sql`${t.status} = 'open'`),
  index("security_flags_listing_idx").on(t.projectId, t.status, t.lastSeenAt.desc()),
  index("security_flags_last_seen_idx").on(t.projectId, t.lastSeenAt),
]);

export const securityDetectorRuns = pgTable("security_detector_runs", {
  projectId: projectRef().primaryKey(),
  leaseOwner: text("lease_owner"),
  leaseExpiresAt: at("lease_expires_at"),
  lastStartedAt: at("last_started_at"),
  lastFinishedAt: at("last_finished_at"),
  /** A message only — never a raw error or stack. */
  lastError: text("last_error"),
  rulesRun: integer("rules_run").notNull().default(0),
  rulesFailed: integer("rules_failed").notNull().default(0),
  rowsCapped: integer("rows_capped").notNull().default(0),
  updatedAt: at("updated_at").defaultNow().notNull(),
});

export const securityAlertDeliveries = pgTable("security_alert_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: projectRef(),
  rule: text("rule", { enum: SECURITY_RULES }).notNull(),
  severity: text("severity", { enum: FLAG_SEVERITIES }).notNull(),
  format: text("format", { enum: ALERT_FORMATS }).notNull(),
  status: text("status", { enum: ALERT_DELIVERY_STATUSES }).notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  /** A message only — never a raw network error. */
  lastError: text("last_error"),
  flagCount: integer("flag_count").notNull(),
  /** The flags included, so a retry can rebuild the message. */
  flagIds: uuid("flag_ids").array().notNull().default(sql`'{}'`),
  createdAt: at("created_at").defaultNow().notNull(),
  updatedAt: at("updated_at").defaultNow().notNull(),
  sentAt: at("sent_at"),
}, (t) => [
  index("security_alert_deliveries_rule_idx").on(t.projectId, t.rule, t.createdAt.desc()),
  index("security_alert_deliveries_status_idx").on(t.projectId, t.status),
]);
