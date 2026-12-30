// Flag evidence is an allowlist per rule, like the ledger's `detail`: a key that is not listed here
// can't reach a flag. Never list one that could hold a user agent, a token or free-form `detail`.
import type { SecurityRuleKey } from "@agora-server/contract";

/** Most sample values (IPs, emails, account ids) one flag stores per key. */
export const EVIDENCE_SAMPLE_MAX = 20;

const WINDOW = ["windowStart", "windowEnd"] as const;

/** `min…` and `threshold` are the settings the rule ran with; the rest is what it measured.
 *  `signInsSince`: how far back counted sign-ins may lie, which is before `windowStart`. */
export const EVIDENCE_KEYS: Record<SecurityRuleKey, readonly string[]> = {
  signup_flood_ip: [...WINDOW, "threshold", "attempts", "rejected", "sampleEmails", "sampleProfileIds"],
  signup_flood_domain: [...WINDOW, "threshold", "attempts", "sampleEmails", "sampleIps"],
  login_guessing_source: [...WINDOW, "minDistinctEmails", "distinctEmails", "failures", "sampleEmails"],
  login_guessing_target: [...WINDOW, "minFailures", "minDistinctIps", "failures", "distinctIps", "sampleIps"],
  login_guessing_pair: [...WINDOW, "minFailures", "failures", "sampleEmails"],
  token_replay: [...WINDOW, "events", "sampleIps"],
  scraper_reads: [],
  dormant_burst: [],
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
