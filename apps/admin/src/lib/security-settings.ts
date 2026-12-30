// The Settings → Security panel's logic, as pure functions. The alert address, secret and token are
// write-only: they live in the draft only until a save, and nothing here may log them, store them or
// put them in a message.
import {
  SECURITY_CONFIG_LIMITS, SECURITY_PUBLIC_MAIL_DOMAINS_MAX, SECURITY_RULES, SECURITY_RULE_DEFAULTS,
  securityConfigPatchSchema, securityMailDomainSchema,
  type AlertFailureReason, type AlertFormat, type FlagSeverity, type SecurityAlertTestResult,
  type SecurityConfigPatch, type SecurityConfigView, type SecurityNumericSetting, type SecurityRuleKey,
} from "@agora-server/contract";
import { SETTINGS_READ_ONLY } from "../config";
import { ApiError } from "./api";
import { isDirty } from "./dirty";
import { canSeeSecurity } from "./security";

// ── access ───────────────────────────────────────────────────────────────────

/** Whether the panel's controls work. A courtesy only: the server refuses the PATCH by itself. */
export function canEditSecurity(
  auth: { isProjectAdmin: boolean; isProjectOwner: boolean; isOperator: boolean },
  user: { settingsReadonly?: boolean } | null | undefined,
  deploymentReadOnly: boolean = SETTINGS_READ_ONLY,
): boolean {
  return canSeeSecurity(auth, user, deploymentReadOnly) && (auth.isProjectOwner || auth.isOperator);
}

// ── rule fields ──────────────────────────────────────────────────────────────

export const RULE_DESCRIPTIONS: Readonly<Record<SecurityRuleKey, string>> = {
  signup_flood_ip: "Many account sign-up attempts from one network address in a short time.",
  signup_flood_domain: "Many sign-up attempts with email addresses at the same domain (big public providers are ignored).",
  login_guessing_source: "One address failing to sign in to many different email addresses.",
  login_guessing_target: "One email address failing to sign in many times, from several network addresses.",
  login_guessing_pair: "One network address failing to sign in to the same email address over and over.",
  token_replay: "A session token that was already exchanged is used again, which suggests it was copied.",
  scraper_reads: "One account, or one address with no account, reading a great deal in an hour while writing almost nothing.",
  dormant_burst: "An account that had been quiet for a long time suddenly makes many requests in an hour.",
  takeover_hint: "A sign-in from an address new to the account, followed soon by a password change.",
  reset_new_network: "A password reset completed from an address the account has not used before.",
};

export interface RuleField {
  key: SecurityNumericSetting;
  label: string;
  help: string;
  unit: string;
  /** In the unit shown, so a percentage for the write ratio. */
  min: number;
  max: number;
}

type FieldText = [key: SecurityNumericSetting, label: string, help: string, unit: string];

const windowField = (label: string, help: string): FieldText => ["windowMinutes", label, help, "minutes"];
const WITHIN = windowField("Within (minutes)", "How far back each check counts.");
const LOOK_BACK = windowField("Look back (minutes)", "How far back each check looks for these events.");
const failures: FieldText = ["failures", "Failed sign-ins", "The rule fires at this many failures.", "failures"];

const FIELDS: Readonly<Record<SecurityRuleKey, readonly FieldText[]>> = {
  signup_flood_ip: [["threshold", "Sign-up attempts from one address", "The rule fires at this many attempts.", "attempts"], WITHIN],
  signup_flood_domain: [["threshold", "Sign-up attempts from one email domain", "The rule fires at this many attempts.", "attempts"], WITHIN],
  login_guessing_source: [["distinctEmails", "Different email addresses tried", "Failed sign-ins against this many addresses.", "emails"], WITHIN],
  login_guessing_target: [failures, ["distinctIps", "From at least this many addresses", "Network addresses the failures came from.", "addresses"], WITHIN],
  login_guessing_pair: [failures, WITHIN],
  token_replay: [LOOK_BACK],
  scraper_reads: [
    ["reads", "Reads in one clock hour", "The rule fires at this many reads that weren't refused.", "reads"],
    ["maxWriteRatio", "Writes below (%)", "Only when writes are less than this share of the requests. Must be above 0.", "%"],
  ],
  dormant_burst: [
    ["dormantDays", "Quiet for at least (days)", "Stays off until the signal ledger covers this long.", "days"],
    ["requests", "Requests in one clock hour", "The rule fires at this many requests.", "requests"],
  ],
  takeover_hint: [windowField("Password change within (minutes)", "Time between the new sign-in and the change.")],
  reset_new_network: [LOOK_BACK],
};

const isRatio = (key: SecurityNumericSetting) => key === "maxWriteRatio";
/** A stored number as the form shows it. */
const shown = (key: SecurityNumericSetting, stored: number) =>
  String(isRatio(key) ? Number((stored * 100).toFixed(8)) : stored);

export function ruleFields(rule: SecurityRuleKey): RuleField[] {
  return FIELDS[rule].map(([key, label, help, unit]) => {
    const [min, max] = SECURITY_CONFIG_LIMITS[key];
    const scale = isRatio(key) ? 100 : 1;
    return { key, label, help, unit, min: min * scale, max: max * scale };
  });
}

// ── draft ────────────────────────────────────────────────────────────────────

export interface RuleDraft {
  enabled: boolean;
  severity: FlagSeverity;
  /** Numbers as typed. */
  values: Partial<Record<SecurityNumericSetting, string>>;
}

export interface SecurityDraft {
  rules: Record<SecurityRuleKey, RuleDraft>;
  publicMailDomains: string[];
  /** Typed in the add-a-domain box, not yet added. */
  newDomain: string;
  countExternalSignups: boolean;
  alertCooldownMinutes: string;
  format: AlertFormat;
  /** Blank means "leave as is" for all three. */
  url: string;
  secret: string;
  token: string;
  removeUrl: boolean;
  removeSecret: boolean;
  removeToken: boolean;
}

function ruleDraft(rule: SecurityRuleKey, config: object): RuleDraft {
  const stored = config as { enabled: boolean; severity: FlagSeverity } & Record<string, number>;
  return {
    enabled: stored.enabled,
    severity: stored.severity,
    values: Object.fromEntries(ruleFields(rule).map((f) => [f.key, shown(f.key, stored[f.key]!)])),
  };
}

export function draftFrom(view: SecurityConfigView): SecurityDraft {
  return {
    rules: Object.fromEntries(SECURITY_RULES.map((k) => [k, ruleDraft(k, view.rules[k])])) as SecurityDraft["rules"],
    publicMailDomains: [...view.publicMailDomains],
    newDomain: "",
    countExternalSignups: view.countExternalSignups,
    alertCooldownMinutes: String(view.alertCooldownMinutes),
    format: view.alert.format,
    url: "",
    secret: "",
    token: "",
    removeUrl: false,
    removeSecret: false,
    removeToken: false,
  };
}

export function resetRule(draft: SecurityDraft, rule: SecurityRuleKey): SecurityDraft {
  return { ...draft, rules: { ...draft.rules, [rule]: ruleDraft(rule, SECURITY_RULE_DEFAULTS[rule]) } };
}

/** Changing the format forgets what was typed for the other one. */
export function withFormat(draft: SecurityDraft, format: AlertFormat): SecurityDraft {
  return { ...draft, format, secret: "", token: "", removeSecret: false, removeToken: false };
}

/** Marks the stored address for removal, or keeps it after all. Removing forgets everything typed. */
export function withUrlRemoval(draft: SecurityDraft, removeUrl: boolean): SecurityDraft {
  return { ...draft, removeUrl, url: "", ...(removeUrl && { secret: "", token: "" }) };
}

export function addMailDomain(draft: SecurityDraft): SecurityDraft {
  const parsed = securityMailDomainSchema.safeParse(draft.newDomain);
  if (!parsed.success) return draft;
  return { ...draft, newDomain: "", publicMailDomains: [...new Set([...draft.publicMailDomains, parsed.data])] };
}

// ── patch ────────────────────────────────────────────────────────────────────

/** The typed number in stored units, or null for something that isn't one. */
function numberFrom(key: SecurityNumericSetting, text: string): number | null {
  const n = text.trim() === "" ? NaN : Number(text);
  if (!Number.isFinite(n)) return null;
  if (isRatio(key)) return Number((n / 100).toFixed(10));
  return Number.isInteger(n) ? n : null;
}

const typedUrl = (draft: SecurityDraft) => (draft.removeUrl ? "" : draft.url.trim());
// A credential typed for an address that is being removed is never stored.
const typedSecret = (draft: SecurityDraft) => (draft.removeUrl || !draft.secret.trim() ? "" : draft.secret);
const typedToken = (draft: SecurityDraft) => (draft.removeUrl ? "" : draft.token.trim());

/** Whether the server's schema takes this credential value. */
const sendable = (field: "url" | "secret" | "token", value: string) =>
  securityConfigPatchSchema.safeParse({ alert: { [field]: value } }).success;

function alertPatch(loaded: SecurityConfigView, draft: SecurityDraft): NonNullable<SecurityConfigPatch["alert"]> {
  const alert: NonNullable<SecurityConfigPatch["alert"]> = {};
  if (draft.format !== loaded.alert.format) alert.format = draft.format;
  const url = typedUrl(draft);
  if (draft.removeUrl) alert.url = null;
  else if (url && sendable("url", url)) alert.url = url;
  if (draft.format === "generic") {
    const secret = typedSecret(draft);
    if (secret) {
      if (sendable("secret", secret)) alert.secret = secret;
    } else if (draft.removeSecret) alert.secret = null;
  }
  if (draft.format === "ntfy") {
    const token = typedToken(draft);
    if (token) {
      if (sendable("token", token)) alert.token = token;
    } else if (draft.removeToken) alert.token = null;
  }
  // A stored credential that isn't re-sent goes with a new address (the server does that only for a new
  // origin), and one the new format doesn't use goes with the format: the form promises both.
  const moved = typeof alert.url === "string";
  const reformatted = alert.format !== undefined;
  const { secretSet, tokenSet } = loaded.alert;
  if (secretSet && alert.secret === undefined && (moved || (reformatted && draft.format !== "generic"))) {
    alert.secret = null;
  }
  if (tokenSet && alert.token === undefined && (moved || (reformatted && draft.format !== "ntfy"))) {
    alert.token = null;
  }
  return alert;
}

/** Only what changed, and only what the server's strict schema accepts. `validateDraft` says what's wrong
 *  with anything left out. */
export function buildPatch(loaded: SecurityConfigView, draft: SecurityDraft): SecurityConfigPatch {
  const patch: SecurityConfigPatch = {};
  const rules: Record<string, Record<string, unknown>> = {};

  for (const key of SECURITY_RULES) {
    const rule = draft.rules[key];
    const before = ruleDraft(key, loaded.rules[key]);
    const changed: Record<string, unknown> = {};
    if (rule.enabled !== before.enabled) changed.enabled = rule.enabled;
    if (rule.severity !== before.severity) changed.severity = rule.severity;
    for (const { key: field } of ruleFields(key)) {
      const n = numberFrom(field, rule.values[field] ?? "");
      if (n !== null && n !== numberFrom(field, before.values[field]!)) changed[field] = n;
    }
    if (Object.keys(changed).length) rules[key] = changed;
  }
  if (Object.keys(rules).length) patch.rules = rules as SecurityConfigPatch["rules"];

  const domainsChanged = isDirty([...draft.publicMailDomains].sort(), [...loaded.publicMailDomains].sort());
  if (domainsChanged && securityConfigPatchSchema.safeParse({ publicMailDomains: draft.publicMailDomains }).success) {
    patch.publicMailDomains = draft.publicMailDomains;
  }
  if (draft.countExternalSignups !== loaded.countExternalSignups) patch.countExternalSignups = draft.countExternalSignups;

  const cooldown = numberFrom("alertCooldownMinutes", draft.alertCooldownMinutes);
  if (cooldown !== null && cooldown !== loaded.alertCooldownMinutes) patch.alertCooldownMinutes = cooldown;

  const alert = alertPatch(loaded, draft);
  if (Object.keys(alert).length) patch.alert = alert;
  return patch;
}

// ── validation ───────────────────────────────────────────────────────────────

/** Said next to a value that is saved as it stands but does nothing useful. */
export function fieldWarning(key: SecurityNumericSetting, text: string): string | undefined {
  return isRatio(key) && numberFrom(key, text) === 0 ? "At 0% the rule can never fire." : undefined;
}

/** What the alert settings still need. The API returns only the stored address's host, so any newly typed
 *  address counts as a different one, for which the server drops the stored secret and token. */
export function alertNeeds(loaded: SecurityConfigView, draft: SecurityDraft) {
  const newAddress = typedUrl(draft) !== "";
  const hasAddress = newAddress || (loaded.alert.host !== null && !draft.removeUrl);
  return {
    secret: draft.format === "generic" && hasAddress
      && (newAddress || !loaded.alert.secretSet || draft.removeSecret),
    tokenDropped: draft.format === "ntfy" && newAddress && loaded.alert.tokenSet && draft.token.trim() === "",
  };
}

function isHttpUrl(value: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function numberError(key: SecurityNumericSetting, text: string): string | null {
  const [min, max] = SECURITY_CONFIG_LIMITS[key];
  const n = numberFrom(key, text);
  if (isRatio(key)) {
    if (n === 0) return "Enter more than 0. At 0% the rule can never fire.";
    return n === null || n < min || n > max ? "Enter a percentage above 0, up to 100." : null;
  }
  return n === null || n < min || n > max ? `Enter a whole number from ${min} to ${max}.` : null;
}

/** Messages keyed like the server's `field`. Empty means the draft can be saved. */
export function validateDraft(loaded: SecurityConfigView, draft: SecurityDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  const set = (field: string, message: string | null) => {
    if (message) errors[field] = message;
  };

  for (const key of SECURITY_RULES) {
    const stored = ruleDraft(key, loaded.rules[key]).values;
    for (const { key: field } of ruleFields(key)) {
      const text = draft.rules[key].values[field] ?? "";
      // A 0% the server already holds is warned about, not blocked: the rest of the form must stay usable.
      if (fieldWarning(field, text) && fieldWarning(field, stored[field]!)) continue;
      set(`rules.${key}.${field}`, numberError(field, text));
    }
  }
  set("alertCooldownMinutes", numberError("alertCooldownMinutes", draft.alertCooldownMinutes));

  if (draft.publicMailDomains.length > SECURITY_PUBLIC_MAIL_DOMAINS_MAX) {
    set("publicMailDomains", `List at most ${SECURITY_PUBLIC_MAIL_DOMAINS_MAX} domains.`);
  } else {
    const bad = draft.publicMailDomains.find((d) => !securityMailDomainSchema.safeParse(d).success);
    if (bad !== undefined) set("publicMailDomains", `Not a domain name: ${bad}`);
  }
  if (draft.newDomain.trim()) {
    set("newDomain", securityMailDomainSchema.safeParse(draft.newDomain).success
      ? "Press Add to include this domain, or clear the box."
      : "That isn't a domain name, for example example.com.");
  }

  const url = typedUrl(draft);
  if (url && !(isHttpUrl(url) && sendable("url", url))) {
    set("alert.url", "Enter a full address starting with https:// or http://.");
  }
  if (draft.format === "generic") {
    const secret = typedSecret(draft);
    if (secret && !sendable("secret", secret)) {
      set("alert.secret", "Use up to 512 characters, without tabs or other control characters.");
    } else if (alertNeeds(loaded, draft).secret && !secret) {
      // The stored secret can't be kept for a new address.
      set("alert.secret", draft.removeSecret && !url
        ? "A generic webhook needs a secret. Enter a replacement, keep the current one, or remove the address."
        : "Enter the signing secret. The generic format needs one, and a new address needs it again.");
    }
  }
  const token = typedToken(draft);
  if (draft.format === "ntfy" && token && !sendable("token", token)) {
    set("alert.token", "A token has no spaces and only plain keyboard characters.");
  }
  return errors;
}

/** Whether saving would send something, or something typed still needs attention. */
export function hasUnsavedChanges(loaded: SecurityConfigView, draft: SecurityDraft): boolean {
  return Object.keys(buildPatch(loaded, draft)).length > 0 || Object.keys(validateDraft(loaded, draft)).length > 0;
}

// ── server answers ───────────────────────────────────────────────────────────

export interface SaveFailure {
  /** The server won't let this login save. */
  denied: boolean;
  field?: string;
  message: string;
}

export function saveFailure(error: unknown): SaveFailure {
  if (error instanceof ApiError) {
    if (error.status === 403) {
      return { denied: true, message: "You can't change these settings. Only a project owner with write access can." };
    }
    if (error.code === "security/alert-target-refused") {
      return { denied: false, field: "alert.url", message: "This address can't be used. It must be a public http(s) address." };
    }
    if (error.status === 400 && error.field) {
      // zod names the list entry ("publicMailDomains.2"); the form has one message for the list.
      return { denied: false, field: error.field.replace(/\.\d+$/, ""), message: error.message };
    }
    if (error.status === 400) return { denied: false, message: error.message };
  }
  return { denied: false, message: "Couldn't save. Try again." };
}

const FAILURE_TEXT: Readonly<Record<AlertFailureReason, string>> = {
  "target refused": "the address was refused, or its host name could not be found.",
  "timed out": "the address did not answer within 5 seconds.",
  "connection failed": "the server could not connect to the address.",
  "http 4xx": "the address rejected the message. Check the address and the secret or token.",
  "http 5xx": "the service at the address had an error of its own.",
  "redirect not followed": "the address redirects elsewhere. Enter the final address.",
};

export function testResultMessage(outcome: SecurityAlertTestResult | Error): { ok: boolean; text: string } {
  if (outcome instanceof Error) {
    const status = outcome instanceof ApiError ? outcome.status : 0;
    if (status === 429) return { ok: false, text: "A test was just sent. Wait a few seconds and try again." };
    if (status === 403) return { ok: false, text: "You can't send test alerts. Only a project owner with write access can." };
    return { ok: false, text: "Couldn't run the test. Try again." };
  }
  if (outcome.status === "failed") return { ok: false, text: `Test failed: ${FAILURE_TEXT[outcome.reason]}` };
  if (outcome.status === "sent") return { ok: true, text: "Test alert sent." };
  return { ok: false, text: "Nothing was sent: no alert address is set up (the generic format also needs a secret)." };
}
