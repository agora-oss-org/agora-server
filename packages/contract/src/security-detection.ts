// Security detection: the literal sets shared by the database schema, the API and the admin app.
// Rules read the signal ledger and raise flags; high and medium flags alert by webhook.
import { z } from "zod";
import { pageParams, timeFilter } from "./query-filters.js";

export const SECURITY_RULES = [
  "signup_flood_ip", "signup_flood_domain", "login_guessing_source", "login_guessing_target",
  "login_guessing_pair", "token_replay", "scraper_reads", "dormant_burst", "takeover_hint",
  "reset_new_network",
] as const;
export type SecurityRuleKey = (typeof SECURITY_RULES)[number];

export const FLAG_SEVERITIES = ["low", "medium", "high"] as const;
export type FlagSeverity = (typeof FLAG_SEVERITIES)[number];

export const FLAG_STATUSES = ["open", "dismissed", "expired"] as const;
export type FlagStatus = (typeof FLAG_STATUSES)[number];

export const FLAG_SUBJECT_TYPES = ["ip", "ip_range", "profile", "email", "email_domain"] as const;
export type FlagSubjectType = (typeof FLAG_SUBJECT_TYPES)[number];

export const ALERT_FORMATS = ["generic", "slack", "ntfy"] as const;
export type AlertFormat = (typeof ALERT_FORMATS)[number];

export const ALERT_DELIVERY_STATUSES = ["pending", "sent", "failed"] as const;
export type AlertDeliveryStatus = (typeof ALERT_DELIVERY_STATUSES)[number];

/** Why a send failed. Fixed texts: nothing about the target or the network ever goes with them. */
export const ALERT_FAILURE_REASONS = [
  "target refused", "timed out", "connection failed", "http 4xx", "http 5xx", "redirect not followed",
] as const;
export type AlertFailureReason = (typeof ALERT_FAILURE_REASONS)[number];

/** Response of POST /admin/security/alerts/test. */
export type SecurityAlertTestResult =
  | { status: "sent" | "not-configured" }
  | { status: "failed"; reason: AlertFailureReason };

/** A short name per rule, for people. */
export const RULE_TITLES: Readonly<Record<SecurityRuleKey, string>> = {
  signup_flood_ip: "Sign-up flood from one address",
  signup_flood_domain: "Sign-up flood from one email domain",
  login_guessing_source: "Password guessing",
  login_guessing_target: "Password guessing against one email",
  login_guessing_pair: "Repeated password guessing on one email",
  token_replay: "Session token used twice",
  scraper_reads: "Possible scraping",
  dormant_burst: "Dormant account suddenly busy",
  takeover_hint: "Possible account takeover",
  reset_new_network: "Password reset from a new network",
};

// ── Per-project configuration (projects.security_config, /settings/security) ──

/** Each rule's thresholds. Every rule also has `enabled` and `severity`. */
export interface SecurityRuleThresholds {
  signup_flood_ip: { threshold: number; windowMinutes: number };
  signup_flood_domain: { threshold: number; windowMinutes: number };
  login_guessing_source: { distinctEmails: number; windowMinutes: number };
  login_guessing_target: { failures: number; distinctIps: number; windowMinutes: number };
  login_guessing_pair: { failures: number; windowMinutes: number };
  token_replay: { windowMinutes: number };
  scraper_reads: { reads: number; maxWriteRatio: number };
  dormant_burst: { dormantDays: number; requests: number };
  takeover_hint: { windowMinutes: number };
  reset_new_network: { windowMinutes: number };
}
export type SecurityRuleConfig<K extends SecurityRuleKey = SecurityRuleKey> =
  { enabled: boolean; severity: FlagSeverity } & SecurityRuleThresholds[K];
export type SecurityRuleConfigs = { [K in SecurityRuleKey]: SecurityRuleConfig<K> };

export const SECURITY_RULE_DEFAULTS: Readonly<SecurityRuleConfigs> = {
  signup_flood_ip: { enabled: true, severity: "high", threshold: 5, windowMinutes: 60 },
  signup_flood_domain: { enabled: true, severity: "high", threshold: 20, windowMinutes: 60 },
  login_guessing_source: { enabled: true, severity: "high", distinctEmails: 10, windowMinutes: 60 },
  login_guessing_target: { enabled: true, severity: "medium", failures: 10, distinctIps: 3, windowMinutes: 60 },
  login_guessing_pair: { enabled: true, severity: "medium", failures: 20, windowMinutes: 60 },
  token_replay: { enabled: true, severity: "high", windowMinutes: 60 },
  scraper_reads: { enabled: true, severity: "medium", reads: 2000, maxWriteRatio: 0.01 },
  dormant_burst: { enabled: true, severity: "low", dormantDays: 30, requests: 200 },
  takeover_hint: { enabled: true, severity: "high", windowMinutes: 60 },
  reset_new_network: { enabled: true, severity: "medium", windowMinutes: 60 },
};

const COUNT = [1, 100_000] as const;
/** `[min, max]` per numeric setting. Out-of-range stored values are clamped when read. All are
 *  whole numbers except `maxWriteRatio`. */
export const SECURITY_CONFIG_LIMITS = {
  threshold: COUNT,
  distinctEmails: COUNT,
  failures: COUNT,
  distinctIps: COUNT,
  reads: COUNT,
  requests: COUNT,
  windowMinutes: [5, 1440],
  maxWriteRatio: [0, 1],
  dormantDays: [7, 365],
  alertCooldownMinutes: [5, 1440],
} as const;
export type SecurityNumericSetting = keyof typeof SECURITY_CONFIG_LIMITS;

export const SECURITY_ALERT_COOLDOWN_DEFAULT_MINUTES = 30;
export const SECURITY_PUBLIC_MAIL_DOMAINS_MAX = 200;

export const securityMailDomainSchema = z.string().trim().toLowerCase().max(253).regex(
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/,
  "Not a domain name",
);

const numericSetting = (name: string) =>
  name === "maxWriteRatio" ? z.number().finite() : z.number().int();

const rulePatchSchema = (key: SecurityRuleKey) =>
  z.object({
    enabled: z.boolean().optional(),
    severity: z.enum(FLAG_SEVERITIES).optional(),
    ...Object.fromEntries(
      Object.keys(SECURITY_RULE_DEFAULTS[key])
        .filter((f) => f !== "enabled" && f !== "severity")
        .map((f) => [f, numericSetting(f).optional()]),
    ),
  }).strict();

// Postgres jsonb refuses NUL and unpaired surrogates, and no credential or URL has any use for the
// other control characters: refuse them here rather than fail at the write.
const UNSTORABLE = /[\p{Cc}\p{Cs}]/u;
const storableText = (max: number) =>
  z.string().min(1).max(max).refine((v) => !UNSTORABLE.test(v), "Control characters are not allowed");

/** PATCH /settings/security: a deep partial of the stored shape, unknown keys refused at every level.
 *  `null` on an alert credential clears it. */
export const securityConfigPatchSchema = z.object({
  rules: z.object(
    Object.fromEntries(SECURITY_RULES.map((k) => [k, rulePatchSchema(k).optional()])) as unknown as {
      [K in SecurityRuleKey]: z.ZodType<Partial<SecurityRuleConfig<K>> | undefined>;
    },
  ).strict().optional(),
  publicMailDomains: z.array(securityMailDomainSchema).max(SECURITY_PUBLIC_MAIL_DOMAINS_MAX)
    .transform((d) => [...new Set(d)]).optional(),
  countExternalSignups: z.boolean().optional(),
  alertCooldownMinutes: z.number().int().optional(),
  alert: z.object({
    format: z.enum(ALERT_FORMATS).optional(),
    url: storableText(2048).nullable().optional(),
    secret: storableText(512).nullable().optional(),
    // Sent in an Authorization header: visible ASCII only.
    token: z.string().max(512).regex(/^[\x21-\x7e]+$/, "Token must be visible ASCII").nullable().optional(),
  }).strict().optional(),
}).strict();
export type SecurityConfigPatch = z.infer<typeof securityConfigPatchSchema>;

export interface SecurityAlertConfig {
  format: AlertFormat;
  url: string | null;
  secret: string | null;
  token: string | null;
}
export interface ResolvedSecurityConfig {
  rules: SecurityRuleConfigs;
  /** The project's additions only; the server also has a built-in list. */
  publicMailDomains: string[];
  countExternalSignups: boolean;
  alertCooldownMinutes: number;
  alert: SecurityAlertConfig;
}
/** What the API returns. The alert URL, secret and token are write-only. */
export interface SecurityConfigView extends Omit<ResolvedSecurityConfig, "alert"> {
  alert: { format: AlertFormat; configured: boolean; host: string | null; secretSet: boolean; tokenSet: boolean };
}

// ── Flags and detector status (GET /admin/security/flags, /status) ──
// Project-admin evidence: like the ledger's, these shapes carry IPs and emails and must never be embedded
// in a member-facing response.

export interface SecurityFlag {
  id: string;
  /** What the rule read: always "ledger" today. */
  source: string;
  rule: SecurityRuleKey;
  ruleTitle: string;
  severity: FlagSeverity;
  status: FlagStatus;
  subjectType: FlagSubjectType;
  subjectValue: string;
  /** The rule's headline number at its last match, and the highest it has been. */
  count: number;
  peakCount: number;
  /** Allowlisted per rule. Sample emails in it are client-supplied: untrusted text. */
  evidence: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Whether an alert has covered this flag, and the severity it had then. */
  alerted: boolean;
  alertSeverity: FlagSeverity | null;
  dismissedById: string | null;
  dismissedAt: string | null;
  /** Until then the same rule and subject raise nothing. */
  suppressUntil: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

/** `since` is inclusive, `until` exclusive; both compare against `lastSeenAt`. */
export const securityFlagsQuerySchema = z.object({
  status: z.enum(FLAG_STATUSES).optional(),
  severity: z.enum(FLAG_SEVERITIES).optional(),
  rule: z.enum(SECURITY_RULES).optional(),
  subjectType: z.enum(FLAG_SUBJECT_TYPES).optional(),
  subjectValue: z.string().trim().min(1).max(320).refine((v) => !v.includes("\0"), "Invalid subject").optional(),
  since: timeFilter.optional(),
  until: timeFilter.optional(),
  ...pageParams,
}).strict();
export type SecurityFlagsQuery = z.infer<typeof securityFlagsQuerySchema>;

export const SECURITY_FLAG_NOTE_MAX = 2000;
const flagNote = z.string().trim().min(1).max(SECURITY_FLAG_NOTE_MAX)
  .refine((v) => !UNSTORABLE.test(v.replace(/[\n\t]/g, "")), "Control characters are not allowed");

/** POST /admin/security/flags/:id/dismiss. Without a note, the flag keeps the one it has. */
export const dismissSecurityFlagSchema = z.object({ note: flagNote.optional() }).strict();
export type DismissSecurityFlag = z.infer<typeof dismissSecurityFlagSchema>;

/** PATCH /admin/security/flags/:id. `null` clears the note. */
export const updateSecurityFlagSchema = z.object({ note: flagNote.nullable() }).strict();
export type UpdateSecurityFlag = z.infer<typeof updateSecurityFlagSchema>;

export interface SecurityRuleStatus {
  rule: SecurityRuleKey;
  title: string;
  /** `unavailable`: switched on, but it can't judge anything yet or with this deployment's settings. */
  state: "on" | "off" | "unavailable";
  reason?: "disabled" | "ledger-too-young" | "retention-too-short";
}

/** Response of GET /admin/security/status. */
export interface SecurityDetectorStatus {
  /** Null, like `lastFinishedAt`, when the checker has never run (or finished) for the project. */
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  /** A fixed message naming at most the rules that failed. */
  lastError: string | null;
  rulesRun: number;
  rulesFailed: number;
  /** Rules that hit the per-run subject limit, so there may be more subjects than were flagged. */
  rowsCapped: number;
  running: boolean;
  rules: SecurityRuleStatus[];
  alerts: {
    configured: boolean;
    lastDelivery: {
      rule: SecurityRuleKey;
      status: AlertDeliveryStatus;
      attempts: number;
      lastError: string | null;
      createdAt: string;
      sentAt: string | null;
    } | null;
  };
  /** Events of the last 24 hours the IP rules can't use. High numbers mean the proxy chain is mis-set. */
  ledger: { recentRowsWithoutIp: number; recentRowsWithPrivateIp: number };
}
