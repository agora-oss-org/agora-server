// Per-project security-detection config, resolved from projects.security_config JSONB: stored values
// overlaid on the defaults, every number clamped, cached ~30 s and invalidated on save. Mirrors
// lib/social-config.ts. The alert URL, secret and token are stored as plaintext jsonb (like the
// project webhook secret) and are write-only over the API.
import { eq } from "drizzle-orm";
import {
  ALERT_FORMATS, FLAG_SEVERITIES, SECURITY_ALERT_COOLDOWN_DEFAULT_MINUTES, SECURITY_CONFIG_LIMITS,
  SECURITY_PUBLIC_MAIL_DOMAINS_MAX, SECURITY_RULES, SECURITY_RULE_DEFAULTS, securityConfigPatchSchema,
  securityMailDomainSchema,
  type ResolvedSecurityConfig, type SecurityAlertConfig, type SecurityConfigPatch, type SecurityConfigView,
  type SecurityNumericSetting, type SecurityRuleConfigs,
} from "@agora-server/contract";
import { getDb } from "../db/index.js";
import { projects } from "../db/schema/index.js";
import { Errors } from "../http/errors.js";
import { env } from "./env.js";
import { logger } from "./logger.js";
import { assertPublicUrl, resolveAndAssertPublic, type LookupFn } from "./ssrf.js";

/** Large public mail providers: many unrelated people share these, so the domain-flood rule skips them. */
export const BUILT_IN_PUBLIC_MAIL_DOMAINS: readonly string[] = [
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com",
  "ymail.com", "rocketmail.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me",
  "protonmail.com", "pm.me", "gmx.com", "gmx.net", "gmx.de", "web.de", "mail.com", "yandex.com",
  "yandex.ru", "mail.ru", "qq.com", "163.com", "126.com", "zoho.com", "fastmail.com", "tutanota.com",
  "tuta.com", "hey.com", "yahoo.co.uk", "hotmail.co.uk", "yahoo.fr", "hotmail.fr", "outlook.fr",
  "orange.fr", "free.fr", "t-online.de", "libero.it", "comcast.net", "verizon.net", "att.net",
  "sbcglobal.net", "naver.com",
];

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

function clamped(value: unknown, fallback: number, setting: SecurityNumericSetting): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const [min, max] = SECURITY_CONFIG_LIMITS[setting];
  const n = setting === "maxWriteRatio" ? value : Math.round(value);
  return Math.min(max, Math.max(min, n));
}
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

/** Stored jsonb → effective config. Anything missing or malformed falls back to its default. */
export function resolveSecurityConfig(stored: unknown): ResolvedSecurityConfig {
  const s = asObj(stored);
  const storedRules = asObj(s.rules);
  const rules = Object.fromEntries(SECURITY_RULES.map((key) => {
    const raw = asObj(storedRules[key]);
    const rule = Object.fromEntries(Object.entries(SECURITY_RULE_DEFAULTS[key]).map(([field, def]) => {
      if (field === "enabled") return [field, bool(raw[field], def as boolean)];
      if (field === "severity") return [field, oneOf(raw[field], FLAG_SEVERITIES, def as never)];
      return [field, clamped(raw[field], def as number, field as SecurityNumericSetting)];
    }));
    return [key, rule];
  })) as unknown as SecurityRuleConfigs;

  const domains = (Array.isArray(s.publicMailDomains) ? s.publicMailDomains : []).flatMap((d) => {
    const parsed = securityMailDomainSchema.safeParse(d);
    return parsed.success ? [parsed.data] : [];
  });
  const alert = asObj(s.alert);

  return {
    rules,
    publicMailDomains: [...new Set(domains)].slice(0, SECURITY_PUBLIC_MAIL_DOMAINS_MAX),
    countExternalSignups: bool(s.countExternalSignups, true),
    alertCooldownMinutes: clamped(s.alertCooldownMinutes, SECURITY_ALERT_COOLDOWN_DEFAULT_MINUTES, "alertCooldownMinutes"),
    alert: {
      format: oneOf(alert.format, ALERT_FORMATS, "generic"),
      url: str(alert.url),
      secret: str(alert.secret),
      token: str(alert.token),
    },
  };
}

/** The built-in providers plus the project's additions. */
export function effectivePublicMailDomains(cfg: ResolvedSecurityConfig): string[] {
  return [...new Set([...BUILT_IN_PUBLIC_MAIL_DOMAINS, ...cfg.publicMailDomains])];
}

/** Whether an alert could be sent: an address, and for `generic` the signing secret. */
export function alertConfigured(alert: SecurityAlertConfig): boolean {
  return alert.url !== null && (alert.format !== "generic" || alert.secret !== null);
}

const invalid = (message: string, field?: string) =>
  Errors.badRequest("security/invalid-config", message, field);

export function parseSecurityConfigPatch(raw: unknown): SecurityConfigPatch {
  const result = securityConfigPatchSchema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  // zod reports an unknown key on its parent; name the key itself.
  const path = issue.code === "unrecognized_keys" ? [...issue.path, issue.keys[0]!] : issue.path;
  throw invalid(issue.message, path.join(".") || undefined);
}

function originOf(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const { origin } = new URL(url);
    return origin === "null" ? null : origin;
  } catch { return null; }
}

/** Apply a validated PATCH to the stored jsonb. Objects merge, arrays replace, a null alert
 *  credential is removed. Returns a new object.
 *
 *  The stored secret and token belong to the destination they were entered for: a patch that sets a
 *  URL of another origin (scheme, host or port), or sets one where none is stored, drops whichever of
 *  the two it does not supply itself. */
export function mergeSecurityConfig(stored: unknown, patch: SecurityConfigPatch): Obj {
  const { rules, alert, ...top } = patch;
  const next: Obj = { ...asObj(stored), ...top };
  if (rules) {
    const merged: Obj = { ...asObj(next.rules) };
    for (const [key, rule] of Object.entries(rules)) merged[key] = { ...asObj(merged[key]), ...(rule as Obj) };
    next.rules = merged;
  }
  if (alert) {
    const current = asObj(next.alert);
    const merged: Obj = { ...current, ...alert };
    if (typeof alert.url === "string") {
      const from = originOf(current.url);
      if (from === null || from !== originOf(alert.url)) {
        if (alert.secret === undefined) delete merged.secret;
        if (alert.token === undefined) delete merged.token;
      }
    }
    for (const [key, value] of Object.entries(merged)) if (value === null) delete merged[key];
    next.alert = merged;
  }
  return next;
}

/** Cross-field rules, checked on the merged result. */
export function assertSecurityConfigConsistent(cfg: ResolvedSecurityConfig): void {
  if (cfg.alert.format === "generic" && cfg.alert.url && !cfg.alert.secret) {
    throw invalid("The generic alert format needs a secret to sign with", "alert.secret");
  }
}

/** Refuse an alert address the server must not POST to. Call when saving AND again when sending.
 *  Private addresses are allowed only by the deployment switch SECURITY_ALERT_ALLOW_PRIVATE_TARGETS.
 *  The error never carries resolver or network text. */
export async function assertAlertTargetAllowed(
  url: string,
  opts: { allowPrivate?: boolean; lookup?: LookupFn } = {},
): Promise<void> {
  const refused = () => Errors.badRequest(
    "security/alert-target-refused",
    "Alert address refused: use an http(s) URL without embedded credentials whose host resolves. "
      + "Private and internal addresses are refused unless the operator sets SECURITY_ALERT_ALLOW_PRIVATE_TARGETS.",
    "alert.url",
  );
  let u: URL;
  try { u = new URL(url); } catch { throw refused(); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw refused();
  if (u.username || u.password) throw refused(); // fetch cannot send these
  if (opts.allowPrivate ?? env.SECURITY_ALERT_ALLOW_PRIVATE_TARGETS) return;
  try {
    assertPublicUrl(url);
    await resolveAndAssertPublic(u.hostname.replace(/^\[|\]$/g, ""), opts.lookup);
  } catch (err) {
    logger.debug({ err }, "security alert target refused");
    throw refused();
  }
}

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try { return new URL(url).host || null; } catch { return null; }
}

/** The API view. The URL (a Slack one is itself a credential), secret and token never leave. */
export function securityConfigView(effective: ResolvedSecurityConfig): SecurityConfigView {
  const { alert, ...rest } = effective;
  return {
    ...rest,
    alert: {
      format: alert.format,
      configured: alertConfigured(alert),
      host: hostOf(alert.url),
      secretSet: alert.secret !== null,
      tokenSet: alert.token !== null,
    },
  };
}

/** The driver's error code, from the error or anything it wraps. */
function driverCode(err: unknown): string | undefined {
  for (let cur = err; cur != null; cur = (cur as { cause?: unknown }).cause) {
    const { code } = cur as { code?: unknown };
    if (typeof code === "string") return code;
  }
  return undefined;
}

/** Write the config. A failed query's error carries its parameters (here the alert URL, secret and
 *  token), and the driver's own error can quote them too, so neither is logged or passed on: the
 *  replacement keeps only the driver code, which is what `isDbConnectionError` reads. */
export async function saveSecurityConfig(projectId: string, next: Record<string, unknown>): Promise<void> {
  try {
    await getDb().update(projects).set({ securityConfig: next }).where(eq(projects.id, projectId));
  } catch (err) {
    const code = driverCode(err);
    logger.error("saving security detection config failed");
    logger.debug({ code }, "saving security detection config failed");
    throw Object.assign(new Error("saving security detection config failed"), { code });
  }
}

const CONFIG_TTL_MS = 30_000;
const cache = new Map<string, { cfg: ResolvedSecurityConfig; at: number }>();

export async function getSecurityConfig(projectId: string): Promise<ResolvedSecurityConfig> {
  const hit = cache.get(projectId);
  if (hit && Date.now() - hit.at < CONFIG_TTL_MS) return hit.cfg;
  const [p] = await getDb()
    .select({ securityConfig: projects.securityConfig })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const cfg = resolveSecurityConfig(p?.securityConfig);
  cache.set(projectId, { cfg, at: Date.now() });
  return cfg;
}

/** Drop the cached config (call after a PATCH to /settings/security). */
export function invalidateSecurityConfig(projectId: string): void {
  cache.delete(projectId);
}
