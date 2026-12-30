# Security Detection & Awareness — Design

> **Status:** IMPLEMENTED (2026-12-30, branch `worktree-security-detection`) — plan:
> [`2026-12-30-security-detection.md`](../plans/2026-12-30-security-detection.md). Project 2 of 4 from
> [`2026-12-29-abuse-defense-brainstorm.md`](2026-12-29-abuse-defense-brainstorm.md). Builds on the
> [signal ledger](2026-12-29-signal-ledger-design.md) (project 1, shipped in 0.24.0).

## Deviations from this design

What was built differently, or decided while building. As-built behaviour is in
[`docs/SECURITY.md`](../../SECURITY.md#-security-detection-and-alerts) and [`docs/MANIFEST.md`](../../MANIFEST.md) →
*admin/security*.

**Rules**
- **"New network" and "distinct IPs" use the same grouping as subjects.** The design grouped only the subject by
  /64. `takeover_hint`, `reset_new_network` and the distinct-IP count of `login_guessing_target` do too; otherwise a
  phone rotating inside its own /64 would look new, and one /64 would count as three networks.
- **`takeover_hint` ignores linking a provider.** That is also an `oauth_login` row (`flow: "link"`), but it is made
  by a session already signed in. The password change must fall in the run's window, and the sign-in may precede the
  change by up to the same number of minutes.
- **`token_replay` sees the first replay of a session's tokens.** Reuse ends them all, and `revoked` is checked
  before `rotated`, so repeats are recorded as `revoked`. One is enough to raise the flag; its count can be low.
- **`scraper_reads` counts reads that weren't refused** (401, 403 or 429), not only successful ones as the rule table
  says. Not-found and failed reads count.
- **Never-a-subject addresses also include** `100.64.0.0/10`, `0.0.0.0/8` and the whole of `::/64` (no public
  address is in it).

**The checker**
- **Each project is judged at the time the sweep reaches it**, not at the sweep's start, and `last_finished_at` is
  the real finish. With one shared time, a slow sweep took leases that had already expired and could overwrite newer
  results.
- **A missed run is caught by the next only if the gap is short.** The design says it without that limit. Rules look
  back over their own window (60 minutes by default) or the current and previous clock hour, so an attack that ended
  before that is never flagged.
- **`GET /status` gets rule availability from the rules themselves** (`ruleAvailability`). Only `dormant_burst` can
  be unavailable.

**Alerts**
- **Two attempts at one alert are at least 60 seconds apart**, and after 5 it is `failed` for good. Its flags stay
  marked as alerted. At one run every 2 minutes, a target that is down for about 10 minutes misses the alert.
- **One project's sends stop after 20 seconds per run**, so a slow target can't hold up the others. The rest waits
  for the next run.
- **Flags are claimed under a transaction-level advisory lock.** Alerts are sent after the lease is released, so two
  runs can overlap there. The pooler rules out session locks only.
- **The alert URL is kept out of traces**, because a Slack URL is a credential.
- **A new destination drops the old credentials.** The server drops the stored secret and token when the URL's
  origin changes. The settings panel clears them for any newly typed address, and on a format change clears the one
  the new format doesn't use.
- **An address with a username or password in it is refused.** A host that doesn't resolve is reported as `target
  refused`.
- **One test alert per project every 10 seconds**, counted per API process.

**API, configuration and admin**
- **Dismissing a flag that isn't open is `409 security/flag-not-open`.** Blank notes are refused; `null` clears one.
- **The alert settings are nested**: `alert.{format, url, secret, token}` instead of `alertFormat`, `alertUrl` and
  so on.
- **The lists of rules, severities, statuses, subject types and formats live in `packages/contract`**, and the
  database schema in `@agora/core` imports them.
- **`maxWriteRatio: 0` is accepted by the API** although `scraper_reads` can then never fire. The settings panel
  refuses it.
- **The admin app has no component tests.** It has no setup for them, so the view logic is in pure functions with
  unit tests and the components are thin. Rendering is not covered by any test.

**Migration:** `0078`. The first draft said `0068`, but `0068`–`0077` were taken by the chat work.

Unchanged, but easy to misremember: alerts go out by webhook only, with no web push, and `reset_new_network` is
medium.

---

Markers: **[Decided]** = Jenova said so. **[Call]** = a choice made while writing this, for her to
check. Unmarked text follows from those.

## Intent

The signal ledger records who signs in and who makes requests, but nobody is reading it. This project
reads it: rules run over the ledger, raise **flags** when something looks like abuse, show them in the
admin app, and wake a human when it is serious.

It is for the people who run a community — platform operators and project owners/admins — so that when
bot signups, password guessing or scraping start, they **know it is happening**. Agora is live but
pre-launch; the point is to have this watching before the audience arrives.

This version informs. It does not act. Throttles, probation, freezes, suspensions and appeals are
project 3, and they will consume the flags this project produces.

## Goals

- Ten rules over the ledger, on by default, tunable per project.
- A flag is one row per ongoing problem, carrying the numbers that triggered it.
- A **Security** tab in admin: the flag feed, a flag's evidence, and a ledger search screen.
- A **Security** settings panel: per-rule switches, thresholds and severity; alert targets.
- High and medium flags alert through a webhook (generic, Slack or ntfy format); low flags only appear
  in admin.
- A later rule over other data (content, reports, the social graph) raises the same kind of flag into
  the same feed and alerting, with no change to flags, the UI or alerts.

## Non-goals

- **Any action on an account, IP or project** (project 3). No throttle, block, hold or suspension, and
  no action buttons in the UI.
- Rules that need data outside the ledger: spam, engagement rings, report abuse, honeypots.
- Network-owner (ASN / datacenter / VPN) lookups. Rules key on IP, account, email and email domain.
- Linking accounts to one person, or matching against banned accounts (project 4).
- An LLM deciding anything.
- **Web push alerts.** The admin app cannot register a push device, so a push would only reach an admin
  who had enabled notifications in a member-facing app. Dropped from this version; see Alerts.
- Evaluating rules inline on the request path.
- A cross-project operator view. Flags are per project, like everything else.
- Rules specific to secure chat beyond what its request counts already feed into the volume rules.

## Anti-goals

- **Detection must never slow, fail or change a member's request.** No rule runs in a request.
- **A flag is evidence, not a verdict.** Nothing here may be read by other code as "this account is
  bad". Project 3 decides what a flag is allowed to trigger.
- **No alert storms.** An attack that lasts an hour is one alert, not thirty.
- **No leak of ledger data.** Flags carry IPs and attempted emails; they follow the ledger's access
  rules and never reach a member-facing response or an `info`/`error` log line.
- **No silent blind spot.** If the checker is not running, or a rule errors, that is visible in admin.

## Constraints

- Every rule in `CLAUDE.md` → Engineering principles applies: server is the trust boundary, gates on
  every route, zod at the boundary, parameterised SQL with explicit casts, tests in the same change
  including negatives, message-only `info`/`error` logs.
- The ledger's facts (see [`docs/SECURITY.md`](../../SECURITY.md#-what-agora-records-about-requests))
  bound what a rule can see:
  - `security_events` has no row for a signup the auth provider refused, and a `signup`/`success` row
    does not prove an account was created. Rules count **attempts**.
  - A failed login stores the attempted email and no account id; a successful one stores the account id
    and no email.
  - `security_activity_hourly` is bucketed by clock hour. On `auth` routes it carries no account for
    the sign-in itself. Counts can be lost on a restart or at the bucket cap.
  - An IP may be empty (short forwarded chain). A rule keyed on IP ignores rows without one.
  - Rows written before 0.24.1 on a mis-set proxy chain may carry a proxy's private address.
- Single-tenant repo. The checker reaches each project's database through `resolveDbFor(projectId)`;
  it never assumes one shared handle.
- New tables ship their own RLS deny-all. Migration is hand-authored, idempotent, number `0078`,
  journal `when` greater than `1798605785000`.
- Settings-read-only principals (`OPERATOR_RO_EMAILS`) are refused everything in this project, reads
  included, as they are for the ledger. They are also **not staff** for this project's purposes: never
  exempt from a rule (the shared demo login has a published password).
- `DATABASE_URL` is a transaction pooler: no session-level advisory locks or session `statement_timeout`.
- A small **ledger change** is part of this project: `token_reuse_detected` gains an allowlisted
  `detail.reason` (`rotated` | `revoked`), set where the event is recorded (`lib/tokens.ts`).

## Approaches

How the rules run. **[Decided]** A.

- **A. Scheduled checker.** A cron-triggered job evaluates every rule as SQL over recent ledger rows,
  then upserts flags and sends alerts. Nothing touches the request path; it behaves the same with one
  API replica or many; a missed run is caught by the next. Cost: a flag appears up to a couple of
  minutes after the behaviour.
- **B. Inline.** Evaluate as each event is recorded. Instant, but adds work to every request, needs
  shared counters across replicas (Redis becomes mandatory) for windowed rules, and puts rule bugs in
  the path of real traffic.
- **C. Mixed.** A, plus an inline hook for the one single-event rule (token replay). Faster for that
  rule; two mechanisms to build and test.

A was chosen because this version only informs, so two minutes of delay costs nothing. When project 3
adds automatic actions, C's inline path can be added for the rules that need it without changing the
flag shape.

## Design

### Rules

Ten rules. **[Decided]** the scope (ledger-only), that all ship **on**, and `reset_new_network` = medium. **[Call]** the thresholds
and severities are starting values; every one is per-project configuration.

| Key | Fires when | Subject | Severity |
|---|---|---|---|
| `signup_flood_ip` | ≥ 5 account-creation attempts from one IP in 60 min | IP | high |
| `signup_flood_domain` | ≥ 20 `signup`/`signup_rejected` events whose email shares one domain in 60 min | email domain | high |
| `login_guessing_source` | one IP has failed `login` against ≥ 10 distinct emails in 60 min | IP | high |
| `login_guessing_target` | one email has ≥ 10 failed `login` from ≥ 3 distinct IPs in 60 min | email | medium |
| `login_guessing_pair` | one IP has ≥ 20 failed `login` against one email in 60 min | IP | medium |
| `token_replay` | a `token_reuse_detected` event with `reason = rotated` for an account in 60 min | account | high |
| `scraper_reads` | one account, or one IP with no account, makes ≥ 2,000 successful reads in one clock hour with writes < 1% | account or IP | medium |
| `dormant_burst` | an account older than 30 days with no activity in the 30 days ending 24 h before the hour makes ≥ 200 requests in one clock hour | account | low |
| `takeover_hint` | a successful sign-in from an IP new to the account, then a `password_change` for it within 60 min | account | high |
| `reset_new_network` | a `password_reset_complete` for an account from an IP new to that account | account | medium |

What the reviewer's check against the recorded data changed:

- **Account-creation attempts** = `signup` + `signup_rejected`, plus `oauth_login` and `external_login`
  rows with `detail.newAccount = true`. Without the last two a flood through a provider raises nothing.
  **[Call]** Counting `external_login` is a per-project switch, default on: a host backend that calls
  `/auth/verify-external-user` for all its users presents one IP and must be able to turn it off.
  `signup_flood_domain` is email-only by nature (provider sign-ups record no email) and says so.
- **`login_guessing_pair`** was added: one IP hammering one email trips neither of the other two rules.
- **`token_replay` needs the new `reason`.** Today any refresh with a revoked token records
  `token_reuse_detected` — including a member's second device after a password change, and a suspended
  member's client. Only `rotated` (a token used again after it was exchanged, past the grace window)
  is a replay. Rows written before the change have no reason and are ignored.
- **`takeover_hint` covers the password-change half only**; `reset_new_network` covers the reset half,
  where the attacker holds the mailbox and never signs in first. "Sign-in" means `login`,
  `oauth_login` or `external_login`. "New to the account" = no earlier event row for that account from
  that IP; both rules skip an account with no earlier event from a public address, and never treat a
  private address as a new network.
- **`scraper_reads`:** a read is a `GET`/`HEAD`, **plus any request in route class `search`** (search
  is `POST`). `denied` and `rate_limited` are subtracted first, so a client looping on 401s is not a
  scraper. A site that renders `/public/*` server-side reaches the API from one IP and can trip this
  rule; the docs say so and the rule can be switched off or its subject dismissed.
- **`dormant_burst`:** the account must be older than the dormant period (`profiles.created_at`), and
  the rule stays off for a project until its ledger has covered that period — otherwise every account
  looks dormant for the first month. It is also off, and shown as such, when
  `SECURITY_ACTIVITY_RETENTION_DAYS` is shorter than the dormant period.

Common behaviour:

- **Event rules** read `security_events` over a sliding window ending at the run time. **Activity
  rules** (`scraper_reads`, `dormant_burst`) read `security_activity_hourly` for the current and the
  previous clock hour, each hour judged alone. The current hour's row is updated every ~10 s, so an
  activity rule fires as soon as the bucket crosses the threshold.
- **[Call] IPv6 subjects are the /64.** One IPv6 customer can rotate freely inside a /64, so IP-keyed
  rules group IPv6 by /64 and store the subject as that network (`2001:db8:1:2::/64`). IPv4 stays a
  single address. The ledger read endpoints gain an `ipRange` filter so a flag can link to its rows.
- **Private, loopback and link-local addresses are never a subject.** They mean the proxy chain is
  mis-set (every member appears as the proxy); the detector banner says so instead of flagging it.
- **[Call] Staff are never flagged by the activity rules.** Staff = a `project_roles` grant, or the
  operator allowlist (an env list — resolved in code with `isOperator()`, not in SQL), and **not**
  settings-read-only. Staff *are* still flagged by `token_replay`, `takeover_hint` and
  `reset_new_network`: a compromised admin is the case most worth knowing about.
- **[Call] `signup_flood_domain` ignores a built-in list of large public mail providers**, extendable
  per project.
- A rule is a pure function of `(config, time)` → SQL → rows of
  `{ subjectType, subjectValue, count, evidence }`. Rules register in one list; a future rule over
  another data source implements the same shape and sets its own `source`.

### Flags

One new table, `security_flags`.

| Column | Notes |
|---|---|
| `id` | uuid |
| `project_id` | cascade on project delete |
| `source` | `ledger` for every rule here; reserved for `content`, `graph`, `reports` later |
| `rule` | rule key |
| `severity` | `low` \| `medium` \| `high`, copied from config when raised, raised if config rises |
| `status` | `open` \| `dismissed` \| `expired` |
| `subject_type` | `ip` \| `ip_range` \| `profile` \| `email` \| `email_domain` |
| `subject_value` | text (an IP via `host(ip)`, an IPv6 /64, a profile uuid, a lower-cased email or domain) |
| `count`, `peak_count` | the rule's headline number at the last evaluation, and the highest it has been (a sliding window makes `count` fall as an attack ends) |
| `evidence` | jsonb, per-rule allowlisted keys (below) |
| `first_seen_at`, `last_seen_at` | first and most recent run in which the rule matched |
| `alert_severity` | the severity this flag was last included in an alert at (null = not yet) |
| `dismissed_by_id`, `dismissed_at`, `suppress_until` | set on dismiss |
| `note` | free text from an admin, ≤ 2,000 chars |
| `created_at`, `updated_at` | |

- **One open flag per `(project, rule, subject)`**, enforced by a partial unique index on open rows.
  A matching run upserts: `count`, `evidence` and `last_seen_at` move; `first_seen_at` does not.
- **Evidence is an allowlist per rule**, like the ledger's `detail`: counts, window bounds, and up to
  20 sample values (IPs, account ids, emails, email domains). Never a user agent string longer than the
  ledger's own cap, never a token, never a password-reset code. The full rows stay in the ledger; the
  flag links to them by filter, it does not copy them.
- **[Call] Expiry.** An open flag whose rule has not matched for 24 hours becomes `expired` on the next
  run. Expired flags stay listed under "All".
- **[Call] Dismiss = snooze.** Dismissing sets `suppress_until = now + 24h`. While it holds, the same
  rule and subject raise nothing. After it, a match raises a **new** flag. This stops a dismissed flag
  reappearing every two minutes without hiding a real recurrence for long.
- **[Call] Retention.** Flags of **every** status are deleted by the existing ledger purge once
  `last_seen_at` is older than `SECURITY_EVENT_RETENTION_DAYS` (default 180) — including open ones, so
  a stopped checker cannot strand IPs and emails forever. No new env var. A flag's evidence can outlive
  the 90-day activity rows it was drawn from; the retention table in `docs/SECURITY.md` gains a row.

### The checker

- `POST /internal/cron/security-detect`, `CRON_SECRET`-gated like the other crons (503 until the
  secret is set), plus `apps/api/scripts/security-detect.mjs` (run through tsx like `drain-embeddings.mjs`, since it needs `src/lib` code). Scheduled **every 2 minutes** in
  `apps/api/crontab`.
- One run: list projects from the shared handle, then for each one work inside
  `runWithDb(await resolveDbFor(id))` (the pattern `lib/community-stats.ts` uses, and what the config
  and role helpers need): load the resolved config → run each enabled rule → upsert flags → expire
  stale flags → send alerts.
- **No overlap.** A lease on the project's `security_detector_runs` row (taken with one conditional
  `UPDATE`, expiring after a few minutes) — not an advisory lock, which the transaction pooler cannot
  hold. A project whose lease is held is skipped.
- **One short transaction per rule**, with `SET LOCAL statement_timeout`, so a failing or slow rule
  cannot abort the others. Alerts are sent **outside** any transaction.
- **Isolation.** A rule that throws is logged (`error` message-only, `debug` with the error) and
  skipped; the other rules and the other projects still run.
- **Bounded.** Each rule query has a row limit (default 200 subjects per rule per run) and a statement
  timeout, so one noisy project cannot stall the run. Hitting the limit is itself recorded (below).
- **Health is visible.** A small `security_detector_runs` table (one row per project: last started,
  last finished, last error message-only, rules run, rules failed, rows capped) feeds a banner in the
  Security tab: "Detection last ran 2 minutes ago" or "Detection has not run for 3 hours". The banner
  goes by the last-run time (the standalone script works without `CRON_SECRET`); it also warns when
  recent ledger rows carry private addresses or no addresses at all.
- The cron handler logs message-only at `info` (the existing crons log their result object at `info`;
  do not copy that).
- An OTel counter per rule outcome (`agora_security_flags_raised_total`, labelled by rule and
  severity, no project label) and one for failed rule runs.

### Alerts

**[Decided]** High and medium flags alert; low flags do not. **[Decided]** The only channel in this
version is the **alert webhook**, in one of three formats: generic, Slack, ntfy. (Web push was dropped:
the admin app has no push registration. It can return with project 3 if admin gains one.)

- **[Call] One alert per rule per run, not per flag.** A password-guessing run against 200 emails is
  200 flags; alerting each would be the storm the anti-goals forbid. Each run sends at most one alert
  per rule: "Password guessing: 12 new flags (high)", naming the single subject when there is only one.
  A flag is included when it is new, or when its severity has risen above `alert_severity`. Count
  changes never re-alert. **[Call]** A per-rule cooldown (default 30 min) holds further alerts for the
  same rule while an attack continues; flags raised during it are still in admin, and the next alert
  after the cooldown reports how many accumulated.
- **A separate address, not the project webhook.** **[Call]** The existing project webhook is a single
  URL for the app's own backend and carries content events; security alerts are for a human.
- **Three formats**, chosen in settings:
  - `generic` — a signed JSON `POST` (`x-signature` HMAC-SHA256 over `timestamp.body`, `x-timestamp`).
    A secret is required. Payload: rule, severity, flag count, and for each flag (capped at 20) its id,
    subject type and value, count, first/last seen.
  - `slack` — a `POST` to a Slack incoming-webhook URL with Slack's message JSON: a headline, then one
    line per flag (capped at 20). The URL is the credential; no signature.
  - `ntfy` — a `POST` to an ntfy topic URL: plain-text body, `Title` and `Priority` headers (high
    severity → high priority), and an optional bearer token for a protected topic.
  The exact Slack and ntfy request shapes must be taken from their current documentation when built,
  not from memory.
- **Sending.** Through a **new SSRF-guarded POST helper** (`lib/ssrf.ts` has only a GET helper, and the
  existing webhook sender has no guard) with `redirect: "manual"` and a short timeout. The URL is
  checked when saved and again when sent.
- **[Call] Private targets are a deployment switch.** The guard refuses private addresses, which blocks
  an ntfy server on the deployer's own network. A new env var `SECURITY_ALERT_ALLOW_PRIVATE_TARGETS`
  (default off) lets the **operator** allow them; it is not a per-project setting, because a project
  owner on a shared deployment must not be able to aim the server at its internal network. When it is
  off, the settings panel says why a private address was refused.
- **Deliveries are recorded** in a small `security_alert_deliveries` table (run, rule, status,
  attempts, last error message-only). A failed send is retried once per run, up to 5 attempts. The
  Security tab shows the last delivery result, so a dead webhook is visible.
- **This is where ledger-derived data leaves the system.** The subject of a flag can be an IP or an
  email, and it goes to whatever the address points at (for Slack and a public ntfy, a third party).
  It is the one path that does not pass `requireLedgerReader`; `CLAUDE.md` and `docs/SECURITY.md` →
  "Who can read it" record the exception, and the settings panel says it next to the address field.
  No admin link is included: no env var gives the API the admin app's address.
- **No address configured = no alerts.** The Security tab says so plainly, so "all rules on" is not
  mistaken for "someone will be told".
- **Test.** `POST /admin/security/alerts/test` sends a clearly-marked sample alert in the configured
  format and returns sent / not configured / failed. Failures are reported generically, never with a
  raw network error. Project owners only; refused for settings-read-only principals.

### Configuration

`projects.security_config` (jsonb, default `{}`), resolved by `lib/security-config.ts` in the same
style as `lib/social-config.ts`: stored values overlaid on defaults, every number clamped to a safe
range, cached ~30 s, invalidated on save.

- Per rule: `enabled`, `severity`, and its thresholds (window minutes where applicable).
- `publicMailDomains` additions; alert cooldown; whether `external_login` counts as a sign-up;
  `alertFormat` (`generic` | `slack` | `ntfy`), `alertUrl`, `alertSecret` (generic) / `alertToken` (ntfy).
- `GET /settings/security` — project admin and not settings-read-only. Returns the effective config.
  Secrets, tokens **and a Slack URL** are write-only: the response says whether one is set and shows at
  most the host, never the value.
- `PATCH /settings/security` — project **owner**, then `assertSettingsWritable`. Zod-validated,
  unknown keys rejected, webhook URL checked with the SSRF guard at save time and again at send time.

### API

All under `/v7/:projectId/admin/security`, all behind `requireAuth` then the ledger gate
(`requireLedgerReader`: project admin, never settings-read-only). All scoped to `c.var.projectId`.

- `GET /flags` — filters `status`, `severity`, `rule`, `subjectType`, `subjectValue`, `since`,
  `until`; paginated; newest `last_seen_at` first.
- `GET /flags/:id` — one flag with its evidence. 404 for another project's flag.
- `POST /flags/:id/dismiss` — body `{ note? }`. Open flags only.
- `PATCH /flags/:id` — `{ note }`.
- `GET /status` — the detector's last run for this project, plus which rules are switched off or
  cannot run yet (and why).
- `POST /alerts/test` — owner only.
- **Fix carried from the ledger review:** `GET /events` and `GET /activity` (and the new `/flags`)
  reject unknown query-parameter names with `400 security/invalid-filter`, so a typo cannot return an
  unfiltered listing. `page` and `limit` stay allowed. Both ledger endpoints also gain `ipRange` (a CIDR,
  bound as `::cidr`, matched with `<<=`).

Shared request/response types and zod schemas live in `packages/contract`.

### Admin UI

`apps/admin/src/routes/security/`, a new top-level **Security** tab shown to project admins and
operators, hidden from settings-read-only logins. (The auth-user shape gains a `settingsReadonly`
field so the app can hide it; today that fact is only a deployment-wide flag in admin. The server still
refuses every route regardless.)

- **Flags** — tabs Open / Dismissed / All; filters for severity and rule; each row shows severity,
  rule name, subject, headline count, first seen, "still active" when `last_seen_at` is within the last
  two runs, and whether it alerted.
- **Flag detail** — the evidence in plain words, the sample values, links into the Ledger view
  pre-filtered to the subject and window, Dismiss, and a note field. No action buttons.
- **Ledger** — a search screen over the existing events and activity endpoints (account, IP, email,
  event type, route class, time range).
- **Detector banner** — last run, or a warning when it is stale or unscheduled.
- **Settings → Security** panel — per-rule on/off, thresholds, severity; alert cooldown; whether
  external sign-ins count as sign-ups; alert format, address and secret/token; "Send test alert".

### Tests

- **Unit** (no DB): config resolution and clamping; the evidence allowlist; each rule's threshold
  logic where it is expressible without SQL; alert decision (raise → alert, count update → no alert,
  severity rise → alert, low → never); each alert format's request shape; dismiss/suppress/expiry
  transitions; staff exemption; public-mail-domain skip.
- **Integration** (real Postgres, per-test project): for each rule, seeded ledger rows just under the
  threshold raise nothing and rows at the threshold raise exactly one flag; a second run updates and
  does not duplicate; rows from another project never raise a flag here; a rule that throws leaves the
  others working; the advisory lock skips a concurrent run.
- **Access negatives:** anonymous 401; member 403; settings-read-only owner 403 on every route here
  including `GET /settings/security`; a project admin cannot read another project's flag; a member-facing
  read for a flagged account contains nothing from the flag; no secret, token or Slack URL appears in a
  response; an alert address pointing at a private address is refused at save and at send unless the
  deployment switch is on, and a project owner cannot turn that switch on.
- **Unknown filter names** return 400 on all three list endpoints.
- **From the builder check:** a revoked-token refresh (second device after a password change) records
  `reason = revoked` and raises no `token_replay`; a new account's first busy hour raises no
  `dormant_burst`; a POST to `/search/*` counts as a read; 401-looping requests do not count as reads;
  a private-address subject is never flagged; an IPv6 rotation inside one /64 is one flag; a
  settings-read-only owner is not exempt from `scraper_reads`; 200 flags in one run produce one alert
  per rule; a failed delivery is retried on the next run and stops after 5 attempts.

### Documentation

`docs/SECURITY.md` (what is detected, that flags hold IPs and emails, who can read them, that the alert
webhook sends personal data to its target, known limits), `docs/MANIFEST.md`, `CHANGELOG.md`, the three `.env`
templates and compose files for `SECURITY_ALERT_ALLOW_PRIVATE_TARGETS`, `apps/api/crontab`, `CLAUDE.md` (cron list, the
new gate rule for flag-derived reads), and `ROADMAP.md`. Run `/propagate` before finishing.

## Known limits to state in the docs

- Detection lags by up to the run interval, and does not run at all without `CRON_SECRET` and the cron.
- Nobody is told anything until an alert address is configured; flags still appear in admin.
- There is no push alert in this version.
- Rules see only what the ledger records: nothing about socket connections, nothing about requests an
  auth provider refused before Agora saw them, and counts lost in a restart are lost to the rules too.
- Without client IPs (a mis-set proxy chain) the IP-keyed rules cannot fire.
- An attacker who rotates IPs under the per-IP thresholds and uses many email domains is not caught by
  these rules; network-owner lookup and account linking (later projects) address that.
- Thresholds are fixed numbers, not learned from the project's normal traffic. A very busy or very
  small community will need to tune them.
- `token_replay` can fire for a harmless client that retries a refresh after the 30-second grace.
- `reset_new_network` also matches a real member who forgot their password while travelling.
- An IPv6 flag names a /64, which can be a household or a whole site, not one device.
- Flags in an external per-tenant database are not purged (same limit as the ledger purge).
- `signup_flood_domain` cannot see sign-ups made through OAuth or an external identity.

## Left to the builder

- Exact SQL per rule, index choices on `security_flags`, and whether any rule needs a new index on the
  ledger tables.
- Clamp ranges for each threshold.
- The built-in public mail domain list.
- Component structure and copy in the admin app, following the Moderation and Steward tabs.
- Lease length and the exact conditional update that takes it.
- Whether alert-delivery rows are purged with flags or on a shorter clock.
