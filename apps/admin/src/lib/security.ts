// The Security tab's view logic, as pure functions. Fetching lives in security-api.ts.
// Flags and the ledger carry IPs and emails: nothing here may hand them to analytics, a page title or a
// toast. The only place they go into the address bar is the Ledger view's own filter query.
import {
  RULE_TITLES, SECURITY_EVENT_TYPES, SECURITY_RULES, securityActivityQuerySchema, securityEventsQuerySchema,
  type FlagSeverity, type FlagStatus, type FlagSubjectType, type SecurityDetectorStatus, type SecurityFlag,
  type SecurityRuleKey, type SecurityRuleStatus,
} from "@agora-server/contract";
import { SETTINGS_READ_ONLY } from "../config";
import { ApiError } from "./api";

const MINUTE = 60_000;

// ── access ───────────────────────────────────────────────────────────────────

/** Whether to show the tab at all. A courtesy only: the server refuses every route by itself. */
export function canSeeSecurity(
  auth: { isProjectAdmin: boolean; isProjectOwner: boolean; isOperator: boolean },
  user: { settingsReadonly?: boolean } | null | undefined,
  deploymentReadOnly: boolean = SETTINGS_READ_ONLY,
): boolean {
  if (deploymentReadOnly || !user || user.settingsReadonly) return false;
  return auth.isProjectAdmin || auth.isProjectOwner || auth.isOperator;
}

export function isAccessDenied(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403
    && (error.code === "security/ledger-denied" || error.code === "roles/admin-only");
}

// ── flags ────────────────────────────────────────────────────────────────────

export const SEVERITY_LABEL: Record<FlagSeverity, string> = { low: "Low", medium: "Medium", high: "High" };
export const SEVERITY_BADGE: Record<FlagSeverity, "info" | "warning" | "danger"> = {
  low: "info", medium: "warning", high: "danger",
};
export const FLAG_STATUS_LABEL: Record<FlagStatus, string> = {
  open: "Open", dismissed: "Dismissed", expired: "Expired",
};
export const SUBJECT_LABEL: Record<FlagSubjectType, string> = {
  ip: "Address", ip_range: "Address range", profile: "Account", email: "Email", email_domain: "Email domain",
};

export type FlagTab = "open" | "dismissed" | "all";

export type FlagListFilters = { status?: FlagStatus; severity?: FlagSeverity; rule?: SecurityRuleKey; page: number };

export function flagFilters(
  tab: FlagTab, severity: FlagSeverity | "", rule: SecurityRuleKey | "", page: number,
): FlagListFilters {
  return {
    ...(tab === "all" ? {} : { status: tab }),
    ...(severity ? { severity } : {}),
    ...(rule ? { rule } : {}),
    page,
  };
}

/** Two detector runs. */
const ACTIVE_MS = 4 * MINUTE;

export function flagIsActive(
  flag: Pick<SecurityFlag, "status" | "lastSeenAt">,
  status: Pick<SecurityDetectorStatus, "lastFinishedAt"> | undefined,
  now: Date = new Date(),
): boolean {
  if (flag.status !== "open") return false;
  const reference = status?.lastFinishedAt ? Date.parse(status.lastFinishedAt) : now.getTime();
  return reference - Date.parse(flag.lastSeenAt) <= ACTIVE_MS;
}

/** The page to go to when the one asked for is past the end (its last row was dismissed), else null. */
export function pageToStepBackTo(meta: { page: number; totalPages: number } | undefined): number | null {
  return meta && meta.page > meta.totalPages ? meta.totalPages : null;
}

// ── notes ────────────────────────────────────────────────────────────────────

/** The API refuses a blank note; clearing one is a separate action that sends `null`. */
export function canSaveNote(draft: string, current: string | null): boolean {
  const text = draft.trim();
  return text !== "" && text !== (current ?? "");
}

/** Without a note the flag keeps the one it has. */
export function dismissBody(draft: string): { note?: string } {
  const note = draft.trim();
  return note ? { note } : {};
}

// ── evidence ─────────────────────────────────────────────────────────────────

export interface EvidenceFact { label: string; value: string }
export interface EvidenceSample { label: string; values: string[] }
export interface EvidenceDescription { facts: EvidenceFact[]; samples: EvidenceSample[] }

type Evidence = Record<string, unknown>;

const num = (e: Evidence, key: string): number | null => (typeof e[key] === "number" ? (e[key] as number) : null);
const time = (e: Evidence, key: string): number | null => {
  const value = e[key];
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : ms;
};
const formatNumber = (n: number): string => n.toLocaleString("en-US");

function plural(n: number, unit: string): string {
  return `${formatNumber(n)} ${unit}${n === 1 ? "" : "s"}`;
}

/** " in one hour", from the window the rule judged; empty when the evidence has none. */
function inWindow(e: Evidence): string {
  const start = time(e, "windowStart");
  const end = time(e, "windowEnd");
  if (start === null || end === null) return "";
  const minutes = Math.round((end - start) / MINUTE);
  if (minutes === 60) return " in one hour";
  return ` in ${minutes % 60 === 0 ? plural(minutes / 60, "hour") : plural(minutes, "minute")}`;
}

/** Counted values first (the headline number leads), then what it took to raise the flag. */
const FACTS: Record<SecurityRuleKey, (e: Evidence) => [string, string | null][]> = {
  signup_flood_ip: (e) => [
    [`Sign-up attempts${inWindow(e)}`, count(e, "attempts")],
    ["Of those, refused", count(e, "rejected")],
    ["Flagged at", atLeast(e, "threshold", "attempts or more")],
  ],
  signup_flood_domain: (e) => [
    [`Sign-up attempts${inWindow(e)}`, count(e, "attempts")],
    ["Flagged at", atLeast(e, "threshold", "attempts or more")],
  ],
  login_guessing_source: (e) => [
    [`Different emails tried${inWindow(e)}`, count(e, "distinctEmails")],
    ["Failed sign-ins", count(e, "failures")],
    ["Flagged at", atLeast(e, "minDistinctEmails", "different emails or more")],
  ],
  login_guessing_target: (e) => {
    const failures = num(e, "minFailures");
    const ips = num(e, "minDistinctIps");
    return [
      [`Failed sign-ins${inWindow(e)}`, count(e, "failures")],
      ["Different addresses they came from", count(e, "distinctIps")],
      ["Flagged at", failures === null || ips === null
        ? null : `${formatNumber(failures)} failures or more from ${formatNumber(ips)} addresses or more`],
    ];
  },
  login_guessing_pair: (e) => [
    [`Failed sign-ins on the most-tried email${inWindow(e)}`, count(e, "failures")],
    ["Flagged at", atLeast(e, "minFailures", "failures or more on one email")],
  ],
  token_replay: (e) => [[`Times an already-used session token came back${inWindow(e)}`, count(e, "events")]],
  scraper_reads: (e) => {
    const reads = num(e, "minReads");
    const ratio = num(e, "maxWriteRatio");
    return [
      ["Reads in one hour that weren't refused", count(e, "reads")],
      ["Changes made in that hour", count(e, "writes")],
      ["Flagged at", reads === null || ratio === null
        ? null : `${formatNumber(reads)} reads or more in one hour, with writes under ${+(ratio * 100).toFixed(2)}%`],
    ];
  },
  dormant_burst: (e) => [
    ["Requests in one hour", count(e, "requests")],
    ["Quiet before that for", atLeast(e, "dormantDays", "days")],
    ["Flagged at", atLeast(e, "minRequests", "requests or more in one hour")],
  ],
  takeover_hint: (e) => [
    ["Sign-ins from a new network, then a password change", count(e, "signIns")],
    ["Sign-ins counted since", when(e, "signInsSince")],
  ],
  reset_new_network: (e) => [[`Password resets from a new network${inWindow(e)}`, count(e, "resets")]],
};

function count(e: Evidence, key: string): string | null {
  const n = num(e, key);
  return n === null ? null : formatNumber(n);
}

function atLeast(e: Evidence, key: string, unit: string): string | null {
  const n = count(e, key);
  return n === null ? null : `${n} ${unit}`;
}

function when(e: Evidence, key: string): string | null {
  const ms = time(e, key);
  return ms === null ? null : new Date(ms).toLocaleString();
}

const SAMPLES: [key: string, label: (rule: SecurityRuleKey) => string][] = [
  ["sampleEmails", (rule) => (rule.startsWith("login_") ? "Emails tried" : "Emails used")],
  ["sampleIps", () => "Addresses seen"],
  ["sampleProfileIds", () => "Accounts created"],
];

export function describeEvidence(flag: Pick<SecurityFlag, "rule" | "evidence">): EvidenceDescription {
  const e = flag.evidence;
  const rows: [string, string | null][] = [
    ...(FACTS[flag.rule]?.(e) ?? []),
    ["Hour starting", when(e, "hour")],
    ["From", when(e, "windowStart")],
    ["To", when(e, "windowEnd")],
  ];
  const facts = rows.flatMap(([label, value]) => (value === null ? [] : [{ label, value }]));
  const samples = SAMPLES.flatMap(([key, label]) => {
    const raw = e[key];
    const values = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
    return values.length > 0 ? [{ label: label(flag.rule), values }] : [];
  });
  return { facts, samples };
}

// ── ledger ───────────────────────────────────────────────────────────────────

export type LedgerView = "events" | "activity";
export type LedgerFilters = Record<string, string>;
export interface LedgerLink { view: LedgerView; filters: LedgerFilters; note?: string }
export interface LedgerState { view: LedgerView; filters: LedgerFilters; page: number }

const LEDGER_KEYS: Record<LedgerView, readonly string[]> = {
  events: Object.keys(securityEventsQuerySchema.shape).filter((k) => k !== "page" && k !== "limit"),
  activity: Object.keys(securityActivityQuerySchema.shape).filter((k) => k !== "page" && k !== "limit"),
};

export function ledgerAccepts(view: LedgerView, key: string): boolean {
  return LEDGER_KEYS[view].includes(key);
}

const HOUR = 60 * MINUTE;

/** The filters to search `view` with. Activity is counted by the hour and `since` compares with the hour's
 *  start, so a later time would drop the hour it falls in. */
export function filtersForView(view: LedgerView, filters: LedgerFilters): LedgerFilters {
  const kept = Object.fromEntries(Object.entries(filters).filter(([key]) => ledgerAccepts(view, key)));
  const since = Date.parse(kept.since ?? "");
  if (view === "activity" && !Number.isNaN(since)) kept.since = new Date(Math.floor(since / HOUR) * HOUR).toISOString();
  return kept;
}

const SUBJECT_FILTER: Record<Exclude<FlagSubjectType, "email_domain">, string> = {
  ip: "ip", ip_range: "ipRange", profile: "profileId", email: "identifier",
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** The ledger rows behind a flag: its address, account or email over the time the rule judged. */
export function ledgerLinkFor(
  flag: Pick<SecurityFlag, "rule" | "subjectType" | "subjectValue" | "evidence">,
): LedgerLink {
  const e = flag.evidence;
  const hourly = flag.rule === "scraper_reads" || flag.rule === "dormant_burst";
  const hour = time(e, "hour");
  const since = hourly ? hour : time(e, flag.rule === "takeover_hint" ? "signInsSince" : "windowStart");
  const until = hourly ? (hour === null ? null : hour + 60 * MINUTE) : time(e, "windowEnd");

  const filters: LedgerFilters = {
    ...(flag.subjectType === "email_domain" ? {} : { [SUBJECT_FILTER[flag.subjectType]]: flag.subjectValue }),
    ...(since === null ? {} : { since: iso(since) }),
    ...(until === null ? {} : { until: iso(until) }),
  };
  const view: LedgerView = hourly ? "activity" : "events";
  return flag.subjectType === "email_domain"
    ? {
        view, filters,
        note: "Search by email isn't available for a whole domain, so this shows everything from that time.",
      }
    : { view, filters };
}

export function ledgerPath({ view, filters }: Pick<LedgerLink, "view" | "filters">, page = 1): string {
  const params = new URLSearchParams({ tab: "ledger", view, ...filters });
  if (page > 1) params.set("page", String(page));
  return `/security?${params.toString()}`;
}

export function ledgerStateFrom(params: URLSearchParams): LedgerState {
  const view: LedgerView = params.get("view") === "activity" ? "activity" : "events";
  const filters: LedgerFilters = {};
  for (const key of LEDGER_KEYS[view]) {
    const value = params.get(key)?.trim();
    if (value) filters[key] = value;
  }
  const page = Number(params.get("page"));
  return { view, filters, page: Number.isInteger(page) && page > 0 ? page : 1 };
}

export const LEDGER_FILTER_LABEL: Record<string, string> = {
  type: "Event", outcome: "Outcome", profileId: "Account id", ip: "IP address", ipRange: "Address range",
  identifier: "Email", routeClass: "Area", since: "From", until: "Before",
};

export function ledgerErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return "Couldn't load the ledger.";
  if (error.code !== "security/invalid-filter") return error.message;
  const label = error.field ? LEDGER_FILTER_LABEL[error.field] : undefined;
  return label ? `Check the “${label}” filter: ${error.message}` : `Check the filters: ${error.message}`;
}

export const EVENT_TYPE_LABEL: Record<(typeof SECURITY_EVENT_TYPES)[number], string> = {
  signup: "Signed up",
  signup_rejected: "Sign-up refused",
  login: "Sign-in",
  logout: "Signed out",
  oauth_login: "Sign-in with a provider",
  external_login: "Sign-in from your own system",
  token_refresh: "Session renewed",
  token_reuse_detected: "Old session token used again",
  password_change: "Password changed",
  password_reset_request: "Password reset asked for",
  password_reset_complete: "Password reset finished",
  email_verify: "Email confirmed",
  verification_email_request: "Confirmation email asked for",
  account_deletion_request: "Account deletion asked for",
  account_deletion_complete: "Account deleted",
};

export const eventTypeLabel = (type: string): string =>
  (EVENT_TYPE_LABEL as Record<string, string>)[type] ?? type;

const pad = (n: number): string => String(n).padStart(2, "0");

/** For a `datetime-local` input, which speaks the browser's zone without saying so. */
export function toLocalInput(value: string | undefined): string {
  const d = new Date(value ?? "");
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Back to the ISO time the API takes. An untouched field keeps `previous`, milliseconds and all. */
export function fromLocalInput(value: string, previous: string | undefined): string | undefined {
  if (!value) return undefined;
  if (previous && toLocalInput(previous) === value) return previous;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

// ── detector banner ──────────────────────────────────────────────────────────

export interface DetectorBannerView {
  state: "ok" | "stale" | "never" | "unknown";
  /** On time and nothing to warn about. */
  healthy: boolean;
  headline: string;
  /** What a screen reader is told: changes with the state, not with the passing minutes. */
  announcement: string;
  warnings: string[];
  inactiveRules: { title: string; reason: string }[];
}

const STALE_MS = 10 * MINUTE;

const INACTIVE_REASON: Record<NonNullable<SecurityRuleStatus["reason"]>, string> = {
  disabled: "switched off in the settings",
  "ledger-too-young": "not enough history recorded yet",
  "retention-too-short": "request history isn't kept long enough for it",
};

function duration(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "less than a minute";
  if (minutes < 120) return plural(minutes, "minute");
  if (minutes < 48 * 60) return plural(Math.floor(minutes / 60), "hour");
  return plural(Math.floor(minutes / (24 * 60)), "day");
}

function failureWarning({ rulesFailed, lastError }: SecurityDetectorStatus): string | null {
  if (rulesFailed > 0) {
    const named = SECURITY_RULES.filter((rule) => new RegExp(`\\b${rule}\\b`).test(lastError ?? ""));
    return named.length > 0
      ? `Failed in the last run: ${named.map((rule) => RULE_TITLES[rule]).join(", ")}.`
      : `${plural(rulesFailed, "rule")} failed in the last run.`;
  }
  return lastError ? `The last run reported a problem: ${lastError}` : null;
}

const ANNOUNCEMENT: Record<DetectorBannerView["state"], string> = {
  ok: "Detection is running.",
  stale: "Detection has not run recently.",
  never: "Detection has not finished a run yet.",
  unknown: "Detection status is unknown.",
};

/** `checkFailed`: the last status request failed, so `status` is an earlier answer. */
export function detectorBanner(
  status: SecurityDetectorStatus, now: Date = new Date(), checkFailed = false,
): DetectorBannerView {
  const { lastStartedAt, lastFinishedAt, alerts, ledger } = status;
  const age = lastFinishedAt ? Math.max(0, now.getTime() - Date.parse(lastFinishedAt)) : null;
  const state = checkFailed ? "unknown" : age === null ? "never" : age > STALE_MS ? "stale" : "ok";
  const headline = state === "unknown"
    ? "Detection status is unknown right now."
    : age === null
      ? lastStartedAt
        ? "A detection run has started but has not finished yet."
        : "Detection has not run yet — is the cron scheduled?"
      : state === "stale"
        ? `Detection has not run for ${duration(age)}.`
        : `Detection last ran ${duration(age)} ago.`;

  const reason = alerts.lastDelivery?.lastError;
  const warnings = [
    checkFailed
      ? "Couldn't check detection status — anything else shown here is from the last successful check." : null,
    failureWarning(status),
    status.rowsCapped > 0
      ? "Some rules found more than one run can report, so there may be more than the flags listed." : null,
    alerts.configured ? null : "No alert address is set — nobody will be told. Flags still appear here.",
    alerts.lastDelivery?.status === "failed"
      ? `The last alert could not be sent${reason ? ` (${reason})` : ""}.` : null,
    ledger.recentRowsWithoutIp > 0 || ledger.recentRowsWithPrivateIp > 0
      ? "Some recent requests were recorded without a real client address — the proxy chain may be mis-set. Rules that need an address can't judge those requests and stay silent about them, the account-takeover rules included."
      : null,
  ].filter((w): w is string => w !== null);

  const inactiveRules = status.rules
    .filter((r) => r.state !== "on")
    .map((r) => ({ title: r.title, reason: r.reason ? INACTIVE_REASON[r.reason] : "not running" }));

  return {
    state, healthy: state === "ok" && warnings.length === 0, headline, announcement: ANNOUNCEMENT[state],
    warnings, inactiveRules,
  };
}
