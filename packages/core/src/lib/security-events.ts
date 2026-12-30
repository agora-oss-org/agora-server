// Signal-ledger event recorder: one `security_events` row per sign-in / sign-up / token / account
// event. A ledger failure never fails or delays a request, and `detail` is built from a per-event
// allowlist so a password, token or reset code can't reach the table by accident.
import type { Context } from "hono";
import type { AuthContext, Variables } from "../http/context.js";
import { getDb, type Db } from "../db/index.js";
import { SECURITY_EVENT_TYPES, securityEvents } from "../db/schema/security.js";
import { ledgerIp } from "./client-ip.js";
import { env } from "./env.js";
import { logger } from "./logger.js";

// Defined beside the table (which types its column from it) to avoid an import cycle.
export { SECURITY_EVENT_TYPES };

export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];
export type SecurityService = "api" | "secure-chat";
export type SecurityDetail = Record<string, string | number | boolean | null>;

export interface SecurityEventInput {
  type: SecurityEventType;
  outcome: "success" | "failure";
  profileId?: string | null;
  /** The attempted email, when no account is resolved. */
  identifier?: string | null;
  /** Keys outside `DETAIL_KEYS[type]` are silently dropped. */
  detail?: SecurityDetail;
}

export interface SecurityEventRow {
  projectId: string;
  eventType: SecurityEventType;
  outcome: "success" | "failure";
  profileId: string | null;
  ip: string | null;
  userAgent: string | null;
  deviceId: null;
  identifier: string | null;
  service: SecurityService;
  detail: SecurityDetail;
}

/** The only `detail` keys each event may store. Never add one that could hold a credential. */
export const DETAIL_KEYS: Record<SecurityEventType, readonly string[]> = {
  signup: ["method", "confirmationRequired"],
  signup_rejected: ["reason"],
  login: ["reason", "method"],
  logout: [],
  oauth_login: ["provider", "newAccount", "flow"],
  external_login: ["newAccount"],
  token_refresh: [],
  token_reuse_detected: ["reason"],
  password_change: [],
  password_reset_request: [],
  password_reset_complete: [],
  email_verify: ["type"],
  verification_email_request: [],
  account_deletion_request: [],
  account_deletion_complete: ["mode"],
};

/**
 * The account a verified token may be recorded under in `projectId`'s ledger, or null. Another project's
 * token names nobody: that account is not this project's to see.
 */
export function ledgerAccount(auth: AuthContext | null | undefined, projectId: string): string | null {
  if (!auth) return null;
  const sameProject = !auth.projectId || auth.projectId.toLowerCase() === projectId.toLowerCase();
  return sameProject ? auth.userId : null;
}

const USER_AGENT_MAX = 512;
const IDENTIFIER_MAX = 320;
const DETAIL_STRING_MAX = 200;

/** Postgres text and jsonb both reject NUL. */
const stripNul = (s: string) => s.replaceAll("\u0000", "");

/** Cut to `max`, dropping lone surrogates (e.g. an emoji split by the cut) — jsonb rejects them. */
const cut = (s: string, max: number) => s.slice(0, max).replace(/\p{Surrogate}/gu, "");

function buildDetail(type: SecurityEventType, detail: SecurityDetail = {}): SecurityDetail {
  const kept: SecurityDetail = {};
  for (const key of DETAIL_KEYS[type]) {
    const value = detail[key];
    if (typeof value === "string") kept[key] = cut(stripNul(value), DETAIL_STRING_MAX);
    else if (value === null || typeof value === "number" || typeof value === "boolean") kept[key] = value;
  }
  return kept;
}

export function buildSecurityEventRow(
  ctx: { projectId: string; ip: string | null; userAgent: string | undefined; service: SecurityService },
  input: SecurityEventInput,
): SecurityEventRow {
  return {
    projectId: ctx.projectId,
    eventType: input.type,
    outcome: input.outcome,
    profileId: input.profileId ?? null,
    ip: ctx.ip,
    userAgent: cut(stripNul(ctx.userAgent ?? "").trim(), USER_AGENT_MAX) || null,
    deviceId: null,
    identifier: cut(stripNul(input.identifier ?? "").trim().toLowerCase(), IDENTIFIER_MAX) || null,
    service: ctx.service,
    detail: buildDetail(input.type, input.detail),
  };
}

function logFailure(err: unknown): void {
  logger.error("recording security event failed");
  logger.debug({ err }, "recording security event failed");
}

/** Awaitable core. Resolves false on failure; never throws. */
export async function writeSecurityEvent(db: Db, row: SecurityEventRow): Promise<boolean> {
  try {
    await db.insert(securityEvents).values(row);
    return true;
  } catch (err) {
    logFailure(err);
    return false;
  }
}

/** Fire-and-forget wrapper for handlers. Never throws, never awaited. */
export function recordSecurityEvent(
  c: Context<{ Variables: Variables }>,
  input: SecurityEventInput,
  service: SecurityService = "api",
): void {
  try {
    const projectId = c.var.projectId;
    if (!projectId) return;
    const ip = ledgerIp(c.req.header("x-forwarded-for"), env.RATE_LIMIT_TRUSTED_HOPS);
    const row = buildSecurityEventRow({ projectId, ip, userAgent: c.req.header("user-agent"), service }, input);
    // Captured synchronously, inside the request's DB scope.
    const db = getDb();
    void writeSecurityEvent(db, row);
  } catch (err) {
    logFailure(err);
  }
}
