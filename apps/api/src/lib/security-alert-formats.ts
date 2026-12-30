// The three request formats a security alert can be sent in, as pure functions: no clock, no network, no
// database. A subject (an IP, an email someone typed at sign-in) is untrusted text. It goes into bodies
// only, never into a header.
import { createHmac } from "node:crypto";
import {
  RULE_TITLES, type AlertFormat, type FlagSeverity, type FlagSubjectType, type SecurityRuleKey,
} from "@agora-server/contract";

/** Most flags one alert lists. */
export const ALERT_FLAG_LIMIT = 20;
/** Longest subject shown in a text format; the generic payload carries it whole. */
const SUBJECT_TEXT_LIMIT = 200;
/** ntfy turns a longer message into a file attachment. */
const NTFY_BODY_BYTES = 4096;
const TEST_MARK = "TEST — no action needed";

export interface AlertFlag {
  id: string;
  subjectType: FlagSubjectType;
  subjectValue: string;
  count: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}
export interface SecurityAlert {
  projectId: string;
  rule: SecurityRuleKey;
  severity: FlagSeverity;
  /** All of them, listed or not. */
  flagCount: number;
  /** Those to list; anything past ALERT_FLAG_LIMIT is left out. */
  flags: readonly AlertFlag[];
  sentAt: Date;
  /** A sample sent from the settings page. */
  test?: boolean;
}
export interface AlertTarget { url: string; secret: string | null; token: string | null }
export interface AlertRequest { url: string; headers: Record<string, string>; body: string }

const SUBJECT_LABELS: Record<FlagSubjectType, string> = {
  ip: "IP", ip_range: "IP range", profile: "Account", email: "Email", email_domain: "Email domain",
};

/** On one line: control, format (bidirectional overrides) and line-separator characters become spaces. */
function oneLine(value: string): string {
  const chars = [...value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ")];
  return chars.length > SUBJECT_TEXT_LIMIT ? `${chars.slice(0, SUBJECT_TEXT_LIMIT).join("")}...` : chars.join("");
}

/** A header value: one line of printable ASCII, anything else dropped. */
export function headerValue(value: string): string {
  return value.replace(/[^\x21-\x7e]+/g, " ").trim();
}

const more = (n: number) => `... and ${n} more`;

/** What the text formats say: a headline that names no subject, and a line per flag that does. */
export function alertText(alert: SecurityAlert): { headline: string; lines: string[] } {
  const flags = alert.flags.slice(0, ALERT_FLAG_LIMIT);
  const lines = flags.map((f) =>
    `${SUBJECT_LABELS[f.subjectType]} ${oneLine(f.subjectValue)}: count ${f.count}, `
      + `first seen ${f.firstSeenAt.toISOString()}, last seen ${f.lastSeenAt.toISOString()}`);
  if (alert.flagCount > flags.length) lines.push(more(alert.flagCount - flags.length));
  const flagWord = alert.flagCount === 1 ? "flag" : "flags";
  return { headline: `${RULE_TITLES[alert.rule]}: ${alert.flagCount} new ${flagWord} (${alert.severity})`, lines };
}

/** Signed like the project webhook (lib/webhooks.ts): hex HMAC-SHA256 over `${timestamp}.${body}`. */
function generic(alert: SecurityAlert, target: AlertTarget): AlertRequest {
  if (!target.secret) throw new Error("the generic alert format needs a secret");
  const flags = alert.flags.slice(0, ALERT_FLAG_LIMIT);
  const body = JSON.stringify({
    type: "security.alert",
    ...(alert.test ? { test: true, message: TEST_MARK } : {}),
    projectId: alert.projectId,
    rule: alert.rule,
    ruleTitle: RULE_TITLES[alert.rule],
    severity: alert.severity,
    flagCount: alert.flagCount,
    flags: flags.map(({ id, subjectType, subjectValue, count, firstSeenAt, lastSeenAt }) =>
      ({ id, subjectType, subjectValue, count, firstSeenAt, lastSeenAt })),
    moreFlags: alert.flagCount - flags.length,
    sentAt: alert.sentAt,
  });
  const timestamp = String(alert.sentAt.getTime());
  return {
    url: target.url,
    headers: {
      "content-type": "application/json",
      "x-timestamp": timestamp,
      "x-signature": createHmac("sha256", target.secret).update(`${timestamp}.${body}`).digest("hex"),
    },
    body,
  };
}

// https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks (read 2026-12-30): POST JSON with
// `text` to the webhook URL, which is itself the credential.
// https://docs.slack.dev/messaging/formatting-message-text (read 2026-12-30): `&`, `<` and `>` are the control
// characters and become HTML entities; `mrkdwn: false` turns formatting (`*`, `_`, `~`, backticks) off for `text`,
// and `parse: "none"` stops bare URLs in it turning into links. https://docs.slack.dev/messaging (same date) lists
// `mrkdwn` in the payload common to every API that publishes messages.
function slack(alert: SecurityAlert, target: AlertTarget): AlertRequest {
  const { headline, lines } = alertText(alert);
  const text = [...(alert.test ? [TEST_MARK] : []), headline, ...lines].join("\n")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    url: target.url,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, mrkdwn: false, parse: "none" }),
  };
}

// https://docs.ntfy.sh/publish/ (read 2026-12-30): POST the message as the body to the topic URL, with `Title`
// and `Priority` (`high`, `default`) headers and `Authorization: Bearer <token>` for a protected topic. A
// message is at most 4,096 bytes, and is shown as plain text unless Markdown is asked for.
function ntfy(alert: SecurityAlert, target: AlertTarget): AlertRequest {
  const { headline } = alertText(alert);
  return {
    url: target.url,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      title: headerValue(alert.test ? `TEST: ${headline}` : headline),
      priority: alert.severity === "high" ? "high" : "default",
      ...(target.token ? { authorization: `Bearer ${headerValue(target.token)}` } : {}),
    },
    body: ntfyBody(alert),
  };
}

/** The flag lines that fit, fewer than 20 if need be. */
function ntfyBody(alert: SecurityAlert): string {
  for (let listed = Math.min(alert.flags.length, ALERT_FLAG_LIMIT); ; listed -= 1) {
    const { lines } = alertText({ ...alert, flags: alert.flags.slice(0, listed) });
    const body = [...(alert.test ? [TEST_MARK] : []), ...lines].join("\n");
    if (listed === 0 || Buffer.byteLength(body) <= NTFY_BODY_BYTES) return body;
  }
}

const BUILDERS: Record<AlertFormat, (alert: SecurityAlert, target: AlertTarget) => AlertRequest> = { generic, slack, ntfy };

/** The POST that delivers `alert` to `target`. Throws for `generic` without a secret. */
export function buildAlertRequest(format: AlertFormat, alert: SecurityAlert, target: AlertTarget): AlertRequest {
  return BUILDERS[format](alert, target);
}
