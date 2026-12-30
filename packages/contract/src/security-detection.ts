// Security detection: the literal sets shared by the database schema, the API and the admin app.
// Rules read the signal ledger and raise flags; high and medium flags alert by webhook.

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
