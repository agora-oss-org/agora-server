// The rules that read `security_events` over a sliding window ending at the run time. Each is one
// parameterised query, pinned to the project and bounded by the window and the limit. They don't log:
// what they return names people. Meaning and thresholds: the detection design spec, "Rules".
import { sql, type SQL } from "drizzle-orm";
import type { ResolvedSecurityConfig, SecurityRuleConfig, SecurityRuleKey } from "@agora-server/contract";
import { getDb } from "../../db/index.js";
import { effectivePublicMailDomains } from "../security-config.js";
import { buildEvidence, EVIDENCE_SAMPLE_MAX } from "./evidence.js";
import {
  emailDomainSubject, emailSubject, ipGroupExpr, ipNetwork, ipSubject, isSubjectIp, profileSubject,
} from "./subjects.js";
import type { Rule, Subject } from "./types.js";

type WindowedRuleKey = Exclude<SecurityRuleKey, "scraper_reads" | "dormant_burst">;

interface QueryInput<K extends WindowedRuleKey> {
  projectId: string;
  config: ResolvedSecurityConfig;
  rule: SecurityRuleConfig<K>;
  windowStart: string;
  windowEnd: string;
  /** `security_events e` rows of this project inside the window. */
  inWindow: SQL;
}

interface RuleDefinition<K extends WindowedRuleKey> {
  key: K;
  subject: (value: string) => Subject;
  /** The evidence key the headline count is stored under. */
  countAs: string;
  /** What the rule ran with (thresholds, extra bounds), as evidence. */
  settings?: (rule: SecurityRuleConfig<K>, windowStart: string) => Record<string, number | string>;
  /** Selects `subject` and `count`, one row per subject; any other column is evidence. */
  query: (input: QueryInput<K>) => SQL;
}

const minutesBefore = (iso: string, minutes: number): string =>
  new Date(Date.parse(iso) - minutes * 60_000).toISOString();

function eventRule<K extends WindowedRuleKey>(def: RuleDefinition<K>): Rule {
  return {
    key: def.key,
    source: "ledger",
    async run({ projectId, now, config, limit }) {
      const rule = config.rules[def.key] as SecurityRuleConfig<K>;
      const windowEnd = now.toISOString();
      const windowStart = minutesBefore(windowEnd, rule.windowMinutes);
      const inWindow = sql`e.project_id = ${projectId}::uuid
        and e.occurred_at > ${windowStart}::timestamptz and e.occurred_at <= ${windowEnd}::timestamptz`;

      const rows = await getDb().execute<{ subject: string; count: number }>(sql`
        ${def.query({ projectId, config, rule, windowStart, windowEnd, inWindow })}
        order by "count" desc, "subject"
        limit ${limit}::int`);
      return rows.map(({ subject, count, ...measured }) => ({
        ...def.subject(subject),
        count,
        evidence: buildEvidence(def.key, {
          windowStart, windowEnd, ...def.settings?.(rule, windowStart), ...measured, [def.countAs]: count,
        }),
      }));
    },
  };
}

/** Up to the evidence cap of an expression's distinct values. Null when there are none. */
const sample = (value: SQL): SQL =>
  sql`to_jsonb((array_agg(distinct ${value}) filter (where ${value} is not null))[1:${EVIDENCE_SAMPLE_MAX}::int])`;

const IP = sql`e.ip`;
const EMAIL = sql`lower(e.identifier)`;
const SAMPLE_IPS = sample(sql`host(e.ip)`);
const FAILED_LOGIN = sql`e.event_type = 'login' and e.outcome = 'failure' and e.identifier is not null`;

const signupFloodIp = eventRule({
  key: "signup_flood_ip",
  subject: ipSubject,
  countAs: "attempts",
  settings: ({ threshold }) => ({ threshold }),
  // A first sign-in through a provider creates an account without a `signup` row.
  query: ({ config, rule, inWindow }) => sql`
    select ${ipGroupExpr(IP)} as "subject", count(*)::int as "count",
      (count(*) filter (where e.event_type = 'signup_rejected'))::int as "rejected",
      ${sample(EMAIL)} as "sampleEmails", ${sample(sql`e.profile_id`)} as "sampleProfileIds"
    from security_events e
    where ${inWindow} and ${isSubjectIp(IP)}
      and (e.event_type in ('signup', 'signup_rejected')
        or (e.event_type in (${config.countExternalSignups ? sql`'oauth_login', 'external_login'` : sql`'oauth_login'`})
          and e.detail->'newAccount' = 'true'::jsonb))
    group by 1
    having count(*) >= ${rule.threshold}::int`,
});

const signupFloodDomain = eventRule({
  key: "signup_flood_domain",
  subject: emailDomainSubject,
  countAs: "attempts",
  settings: ({ threshold }) => ({ threshold }),
  query: ({ config, rule, inWindow }) => {
    // Drizzle renders a JS array as a parenthesised list, not an array literal: bind each value.
    const publicDomains = sql.join(effectivePublicMailDomains(config).map((d) => sql`${d}::text`), sql`, `);
    // The domain is what follows the last @; without one it is null, and null is never "not in".
    return sql`
      select d.domain as "subject", count(*)::int as "count",
        ${sample(EMAIL)} as "sampleEmails", ${SAMPLE_IPS} as "sampleIps"
      from security_events e
      cross join lateral (select substring(${EMAIL} from '@([^@]+)$') as domain) d
      where ${inWindow} and e.event_type in ('signup', 'signup_rejected')
        and d.domain not in (${publicDomains})
      group by 1
      having count(*) >= ${rule.threshold}::int`;
  },
});

const loginGuessingSource = eventRule({
  key: "login_guessing_source",
  subject: ipSubject,
  countAs: "distinctEmails",
  settings: ({ distinctEmails }) => ({ minDistinctEmails: distinctEmails }),
  query: ({ rule, inWindow }) => sql`
    select ${ipGroupExpr(IP)} as "subject", count(distinct ${EMAIL})::int as "count",
      count(*)::int as "failures", ${sample(EMAIL)} as "sampleEmails"
    from security_events e
    where ${inWindow} and ${FAILED_LOGIN} and ${isSubjectIp(IP)}
    group by 1
    having count(distinct ${EMAIL}) >= ${rule.distinctEmails}::int`,
});

const loginGuessingTarget = eventRule({
  key: "login_guessing_target",
  subject: emailSubject,
  countAs: "failures",
  settings: ({ failures, distinctIps }) => ({ minFailures: failures, minDistinctIps: distinctIps }),
  query: ({ rule, inWindow }) => sql`
    select ${EMAIL} as "subject", count(*)::int as "count",
      count(distinct ${ipNetwork(IP)})::int as "distinctIps", ${SAMPLE_IPS} as "sampleIps"
    from security_events e
    where ${inWindow} and ${FAILED_LOGIN}
    group by 1
    having count(*) >= ${rule.failures}::int and count(distinct ${ipNetwork(IP)}) >= ${rule.distinctIps}::int`,
});

const loginGuessingPair = eventRule({
  key: "login_guessing_pair",
  subject: ipSubject,
  countAs: "failures",
  settings: ({ failures }) => ({ minFailures: failures }),
  // One match per IP, however many emails it hammers: the count is the worst of them.
  query: ({ rule, inWindow }) => sql`
    select p.source as "subject", max(p.failures) as "count",
      to_jsonb((array_agg(p.email order by p.failures desc, p.email))[1:${EVIDENCE_SAMPLE_MAX}::int]) as "sampleEmails"
    from (
      select ${ipGroupExpr(IP)} as source, ${EMAIL} as email, count(*)::int as failures
      from security_events e
      where ${inWindow} and ${FAILED_LOGIN} and ${isSubjectIp(IP)}
      group by 1, 2
      having count(*) >= ${rule.failures}::int
    ) p
    group by 1`,
});

const tokenReplay = eventRule({
  key: "token_replay",
  subject: profileSubject,
  countAs: "events",
  // Only `rotated` is a replay. A revoked token is also what a signed-out second device sends.
  query: ({ inWindow }) => sql`
    select e.profile_id::text as "subject", count(*)::int as "count", ${SAMPLE_IPS} as "sampleIps"
    from security_events e
    where ${inWindow} and e.event_type = 'token_reuse_detected' and e.detail->>'reason' = 'rotated'
      and e.profile_id is not null
    group by 1`,
});

/** Event `e` came from a network its account had never used, and the account has a history to compare
 *  with. Looks back over the whole ledger, not just the window. */
const fromNewNetwork = (projectId: string): SQL => {
  const earlier = sql`select 1 from security_events h
    where h.project_id = ${projectId}::uuid and h.profile_id = e.profile_id and h.occurred_at < e.occurred_at`;
  return sql`e.ip is not null
    and exists (${earlier} and h.ip is not null)
    and not exists (${earlier} and ${ipNetwork(sql`h.ip`)} = ${ipNetwork(IP)})`;
};

/** The password change is the event inside the window. The sign-in may precede it by up to the same
 *  number of minutes again, so a change long after the sign-in is still seen by several runs. */
const signInsSince = (rule: SecurityRuleConfig<"takeover_hint">, windowStart: string): string =>
  minutesBefore(windowStart, rule.windowMinutes);

const takeoverHint = eventRule({
  key: "takeover_hint",
  subject: profileSubject,
  countAs: "signIns",
  settings: (rule, windowStart) => ({ signInsSince: signInsSince(rule, windowStart) }),
  // Linking a provider to a signed-in account is an `oauth_login` row too, told apart by its flow.
  query: ({ projectId, rule, windowStart, windowEnd }) => sql`
    select e.profile_id::text as "subject", count(*)::int as "count", ${SAMPLE_IPS} as "sampleIps"
    from security_events e
    where e.project_id = ${projectId}::uuid
      and e.occurred_at > ${signInsSince(rule, windowStart)}::timestamptz and e.occurred_at <= ${windowEnd}::timestamptz
      and e.event_type in ('login', 'oauth_login', 'external_login') and e.outcome = 'success'
      and e.detail->>'flow' is distinct from 'link'
      and exists (
        select 1 from security_events c
        where c.project_id = ${projectId}::uuid and c.profile_id = e.profile_id
          and c.event_type = 'password_change' and c.outcome = 'success'
          and c.occurred_at > ${windowStart}::timestamptz and c.occurred_at <= ${windowEnd}::timestamptz
          and c.occurred_at > e.occurred_at and c.occurred_at <= e.occurred_at + make_interval(mins => ${rule.windowMinutes}::int))
      and ${fromNewNetwork(projectId)}
    group by 1`,
});

const resetNewNetwork = eventRule({
  key: "reset_new_network",
  subject: profileSubject,
  countAs: "resets",
  query: ({ projectId, inWindow }) => sql`
    select e.profile_id::text as "subject", count(*)::int as "count", ${SAMPLE_IPS} as "sampleIps"
    from security_events e
    where ${inWindow} and e.event_type = 'password_reset_complete' and e.outcome = 'success'
      and e.profile_id is not null and ${fromNewNetwork(projectId)}
    group by 1`,
});

export const EVENT_RULES: readonly Rule[] = [
  signupFloodIp, signupFloodDomain, loginGuessingSource, loginGuessingTarget, loginGuessingPair,
  tokenReplay, takeoverHint, resetNewNetwork,
];
