// Flag evidence is an allowlist per rule, like the ledger's `detail`: a key that is not listed here
// can't reach a flag. Never list one that could hold a user agent, a token or free-form `detail`.
import { sql, type SQL } from "drizzle-orm";
import type { SecurityRuleKey } from "@agora-server/contract";

/** Most sample values (IPs, emails, account ids) one flag stores per key. */
export const EVIDENCE_SAMPLE_MAX = 20;

/** Up to that many of an SQL expression's distinct values. Null when there are none. */
export const sampleOf = (value: SQL): SQL =>
  sql`to_jsonb((array_agg(distinct ${value}) filter (where ${value} is not null))[1:${EVIDENCE_SAMPLE_MAX}::int])`;

const WINDOW = ["windowStart", "windowEnd"] as const;

/** `min…` and `threshold` are the settings the rule ran with; the rest is what it measured.
 *  `hour`: the start of the clock hour an activity rule judged.
 *  `signInsSince`: how far back counted sign-ins may lie, which is before `windowStart`. */
export const EVIDENCE_KEYS: Record<SecurityRuleKey, readonly string[]> = {
  signup_flood_ip: [...WINDOW, "threshold", "attempts", "rejected", "sampleEmails", "sampleProfileIds"],
  signup_flood_domain: [...WINDOW, "threshold", "attempts", "sampleEmails", "sampleIps"],
  login_guessing_source: [...WINDOW, "minDistinctEmails", "distinctEmails", "failures", "sampleEmails"],
  login_guessing_target: [...WINDOW, "minFailures", "minDistinctIps", "failures", "distinctIps", "sampleIps"],
  login_guessing_pair: [...WINDOW, "minFailures", "failures", "sampleEmails"],
  token_replay: [...WINDOW, "events", "sampleIps"],
  scraper_reads: ["hour", "minReads", "maxWriteRatio", "reads", "writes", "sampleIps"],
  dormant_burst: ["hour", "dormantDays", "minRequests", "requests", "sampleIps"],
  takeover_hint: [...WINDOW, "signInsSince", "signIns", "sampleIps"],
  reset_new_network: [...WINDOW, "resets", "sampleIps"],
};

export function buildEvidence(rule: SecurityRuleKey, raw: Record<string, unknown>): Record<string, unknown> {
  const evidence: Record<string, unknown> = {};
  for (const key of EVIDENCE_KEYS[rule]) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    evidence[key] = Array.isArray(value) ? value.slice(0, EVIDENCE_SAMPLE_MAX) : value;
  }
  return evidence;
}
