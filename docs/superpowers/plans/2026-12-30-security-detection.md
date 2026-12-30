# Security Detection & Awareness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rules read the signal ledger, raise flags, show them in a new admin Security tab, and alert by webhook.

**Architecture:** A scheduled checker (cron, every 2 minutes) runs each rule as SQL per project, upserts one flag per ongoing problem, and sends at most one alert per rule per run. Nothing runs on the request path. Flags follow the ledger's access rules; the alert webhook is the one path by which flag data leaves.

**Tech Stack:** Hono + Drizzle/Postgres (`apps/api`, `packages/core`), zod in `packages/contract`, React + TanStack Query admin (`apps/admin`), vitest (unit + real-Postgres integration).

**Spec:** `docs/superpowers/specs/2026-12-30-security-detection-design.md` — read it first; it is the binding authority and carries the rule table, the flag columns and the alert rules this plan does not repeat.

## Global Constraints

- Detection never runs in a request and never changes a member's response.
- Every new route: `requireAuth`, then `requireLedgerReader(c)` (`apps/api/src/lib/security-ledger-access.ts` — project admin, never settings-read-only), every query pinned to `c.var.projectId`. Saves and the test alert also need `requireProjectOwner(c)` then `assertSettingsWritable(c)`.
- Flag data (IPs, emails) never appears in a member-facing response or on an `info`/`error` log line. Raw errors only on `debug`, data object first.
- Parameterised SQL with explicit casts (`::uuid`, `::inet`, `::cidr`, `::timestamptz`). zod at the boundary; unknown keys and unknown query names rejected.
- `DATABASE_URL` is a transaction pooler: no session advisory locks, no session `statement_timeout`. Use `SET LOCAL` inside a transaction.
- `getDb()` per call site; outside a request work inside `runWithDb(await resolveDbFor(projectId))`.
- Migration `0078` (`0068`–`0077` were taken by the chat work), hand-authored, idempotent, its own RLS deny-all on each new table, journal `when` > `1798605785000`. Apply with `pnpm db:migrate:run`, never `db:migrate`. Never touch the dev or prod database from a task; integration tests use `TEST_DATABASE_URL`.
- Staff = a `project_roles` grant or `isOperator()`, and **not** settings-read-only.
- Error code for a bad filter or parameter: `400 security/invalid-filter` with `field`. Gate refusal: `403 security/ledger-denied`.
- Slack and ntfy request shapes are taken from their current documentation when built, not from memory.
- Tests ship in the same task, negatives included. `pnpm -r typecheck` and `pnpm test` pass before a task is done. Commits are DCO-signed (`git commit -s`).

## Review Focus

- Ledger rows with no IP, or a private/loopback IP (a mis-set proxy chain): never a flag subject — Task 5.
- A second device refreshing after a password change (`reason = revoked`): no `token_replay` — Tasks 1 and 4.
- A brand-new project, and a brand-new account: no `dormant_burst` — Task 5.
- 200 subjects matching one rule in one run: one alert, and the row cap recorded — Tasks 6 and 7.
- An alert address that is private, redirects, or times out: refused or failed cleanly; never a 500, never a raw network error in a response — Task 7.

---

### Task 1: Ledger groundwork

**Files:**
- Modify: `apps/api/src/lib/tokens.ts`, `packages/core/src/lib/security-events.ts` (+ its test)
- Modify: `packages/contract/src/security.ts`, `apps/api/src/routes/admin-security.ts`
- Modify: `packages/contract/src/` auth-user type, `apps/api/src/lib/shape.ts` (`shapeAuthUser`)
- Test: `apps/api/test/integration/security-events-auth.test.ts`, `apps/api/test/integration/security-ledger-read.test.ts`

**Interfaces:**
- Produces: `token_reuse_detected` rows carry `detail.reason: "rotated" | "revoked"`.
- Produces: both ledger list endpoints accept `ipRange` (CIDR) and reject unknown query names.
- Produces: `AuthUser.settingsReadonly: boolean`.

- [ ] Failing tests: a refresh with a token that was already exchanged (past the grace window) records `reason: "rotated"`; a refresh after `revokeAllForProfile` records `reason: "revoked"`; `?profileid=x` → 400 `security/invalid-filter`; `?ipRange=2001:db8:1:2::/64` returns only rows inside it; `?ipRange=nonsense` → 400; `page`/`limit` still accepted.
- [ ] Implement: add `reason` to `DETAIL_KEYS.token_reuse_detected`; set it at both recording sites in `tokens.ts`; `.strict()` the two filter schemas with `page`/`limit` allowed; add `ipRange` bound as `::cidr` with `ip <<= $1`; add `settingsReadonly` to the auth-user shape from `c.var.auth`.
- [ ] Run the two integration files and `pnpm -r typecheck && pnpm test`. Commit.

### Task 2: Schema

**Files:**
- Create: `apps/api/drizzle/0078_security_detection.sql`; Modify: `apps/api/drizzle/meta/_journal.json`
- Create: `packages/core/src/db/schema/security-detection.ts`; Modify: `packages/core/src/db/schema/index.ts`, `packages/core/src/db/schema/projects.ts`, `packages/core/src/lib/env.ts`
- Test: `apps/api/test/integration/security-detection-schema.test.ts`, `packages/core/src/lib/env.test.ts`

**Interfaces:**
- Produces: tables `securityFlags`, `securityDetectorRuns`, `securityAlertDeliveries`; column `projects.securityConfig` (jsonb, default `{}`); `env.SECURITY_ALERT_ALLOW_PRIVATE_TARGETS: boolean` (default false).
- Produces: exported literal lists `SECURITY_RULES` (the ten keys), `FLAG_SEVERITIES`, `FLAG_STATUSES`, `FLAG_SUBJECT_TYPES`, `ALERT_FORMATS`.

- [ ] Failing tests: each table exists with RLS enabled and a deny-all policy; two open flags for one `(project, rule, subject_type, subject_value)` violate the partial unique index; a dismissed one plus an open one do not; deleting a project cascades; the env var parses `true`/`false`/unset/empty and rejects junk.
- [ ] Write the migration with the columns in the spec's Flags table, plus `security_detector_runs` (one row per project: lease owner/expiry, last started/finished, last error message, rules run/failed, rows capped) and `security_alert_deliveries` (project, rule, run time, format, status, attempts, last error message, flag count, severity).
- [ ] Run the new file, typecheck, unit suite. Commit.

### Task 3: Security config

**Files:**
- Create: `apps/api/src/lib/security-config.ts` (+ `.test.ts`); `packages/contract/src/security-detection.ts`
- Modify: `apps/api/src/routes/misc.ts` (beside the other `/settings/*` routes), `packages/contract/src/index.ts`
- Test: `apps/api/test/integration/security-settings.test.ts`

**Interfaces:**
- Produces: `getSecurityConfig(projectId): Promise<ResolvedSecurityConfig>`, `invalidateSecurityConfig(projectId)`, `securityConfigView(stored, effective)`.
- Produces: `ResolvedSecurityConfig = { rules: Record<RuleKey, { enabled; severity; ...thresholds }>; publicMailDomains: string[]; countExternalSignups: boolean; alertCooldownMinutes: number; alert: { format; url: string | null; secret: string | null; token: string | null } }`.
- Produces: `GET` and `PATCH /v7/:projectId/settings/security`.

- [ ] Failing unit tests: empty stored config yields the spec's defaults for all ten rules; every numeric threshold clamps at both ends; an unknown rule key or unknown top-level key is rejected by the schema; the view never contains `secret`, `token`, or a Slack URL (it reports `set: true` and the host only).
- [ ] Failing integration tests: member 403; settings-read-only owner 403 on `GET` and `PATCH`; admin (non-owner) can `GET`, gets 403 on `PATCH`; owner saves and the next `GET` reflects it; saving a private alert URL is refused while the deployment switch is off.
- [ ] Implement in the style of `lib/social-config.ts` (stored overlaid on defaults, clamped, ~30 s cache). Commit.

### Task 4: Rule framework and the event rules

**Files:**
- Create: `apps/api/src/lib/security-rules/types.ts`, `registry.ts`, `evidence.ts`, `event-rules.ts` (+ unit tests)
- Test: `apps/api/test/integration/security-rules-events.test.ts`

**Interfaces:**
- Produces: `type RuleMatch = { subjectType; subjectValue: string; count: number; evidence: Record<string, unknown> }`.
- Produces: `type Rule = { key: RuleKey; source: "ledger"; run(ctx: { projectId: string; now: Date; config: ResolvedSecurityConfig; limit: number }): Promise<RuleMatch[]> }`.
- Produces: `RULES: Rule[]` and `buildEvidence(rule, raw)` (per-rule allowlist; at most 20 sample values).
- Consumes: `getSecurityConfig`, the ledger tables.

- [ ] Failing integration tests, per rule (`signup_flood_ip`, `signup_flood_domain`, `login_guessing_source`, `login_guessing_target`, `login_guessing_pair`, `token_replay`, `takeover_hint`, `reset_new_network`): seeded rows one under the threshold → no match; at the threshold → exactly one match with the right subject and count; identical rows in a second project → no match here; rows older than the window → no match.
- [ ] Also failing: an `oauth_login` with `newAccount: true` counts toward `signup_flood_ip`, one without does not; `external_login` stops counting when `countExternalSignups` is false; gmail.com never matches `signup_flood_domain`; a `token_reuse_detected` with `reason: "revoked"` or no reason never matches; the two "new IP" rules skip an account with no earlier IP-bearing event; a disabled rule is not run.
- [ ] Implement each rule as one parameterised query; evidence through `buildEvidence`. Commit.

### Task 5: Activity rules and subject hygiene

**Files:**
- Create: `apps/api/src/lib/security-rules/activity-rules.ts`, `subjects.ts`, `staff.ts` (+ unit tests)
- Test: `apps/api/test/integration/security-rules-activity.test.ts`

**Interfaces:**
- Produces: `normalizeIpSubject(ip): { subjectType: "ip" | "ip_range"; subjectValue: string } | null` (IPv4 → the address; IPv6 → its /64; private, loopback, link-local → `null`).
- Produces: `loadStaffIds(projectId, profileIds): Promise<Set<string>>` (role grants + `isOperator()`, minus settings-read-only accounts).
- Produces: the `scraper_reads` and `dormant_burst` rules, appended to `RULES`.
- Consumes: `normalizeIpSubject` is applied to every IP-keyed match from Task 4 as well.

- [ ] Failing unit tests for `normalizeIpSubject`: IPv4 passes through; two addresses in one /64 give the same subject; `10.0.0.222`, `127.0.0.1`, `::1`, `fe80::1`, `fc00::1` → `null`; an IPv4-mapped IPv6 address is treated as IPv4.
- [ ] Failing integration tests: 2,000 GETs with < 1% writes → `scraper_reads`; the same volume of `POST /search/*` (route class `search`) → matches; the same volume where most are `denied` → no match; a staff account → no match; a settings-read-only owner → matches; an anonymous IP → matches as an IP subject; a private IP → no match.
- [ ] Failing: `dormant_burst` matches an old account silent for 30 days then 200 requests; does not match an account created last week; does not match while the project's oldest activity row is younger than the dormant period; is reported as "cannot run" when `SECURITY_ACTIVITY_RETENTION_DAYS` < the period.
- [ ] Implement. Commit.

### Task 6: The checker

**Files:**
- Create: `apps/api/src/lib/security-detector.ts` (+ `.test.ts`), `apps/api/scripts/security-detect.mjs`
- Modify: `apps/api/src/app.ts` (cron route), `apps/api/crontab`, `apps/api/src/lib/telemetry.ts`
- Test: `apps/api/test/integration/security-detector.test.ts`

**Interfaces:**
- Produces: `runSecurityDetection(now?: Date): Promise<{ projects: number; flagsRaised: number; rulesFailed: number }>` and `detectProject(projectId, now)`.
- Produces: `POST /internal/cron/security-detect` (`cronGuard`), crontab line `*/2 * * * *`.
- Consumes: `RULES`, `getSecurityConfig`, Task 7's `sendAlertsForProject(projectId, now)` (called after flags are written; stub it until Task 7 lands).

- [ ] Failing integration tests: a first run raises a flag with `first_seen_at = last_seen_at`; a second run on the same data updates `count`, `peak_count` and `last_seen_at` and creates no second row; a rule that throws leaves the other rules' flags written and records `rules_failed = 1` with a message-only error; a held, unexpired lease skips the project; an expired lease is taken; an open flag unmatched for 24 h becomes `expired`; a dismissed subject inside `suppress_until` raises nothing and after it raises a new flag; a rule returning more than the limit records `rows_capped`.
- [ ] Failing route tests (set and restore `env.CRON_SECRET` as `digests.test.ts` does): no secret → 503; wrong secret → 401 and nothing written; right secret → 200.
- [ ] Implement: list projects from the shared handle; per project `runWithDb(await resolveDbFor(id))`; lease by one conditional `UPDATE`/upsert on `security_detector_runs`; each rule in its own transaction with `SET LOCAL statement_timeout`; counters `agora_security_flags_raised_total` and `agora_security_rule_failures_total`; `info` logs message-only. Commit.

### Task 7: Alerts

**Files:**
- Create: `apps/api/src/lib/security-alerts.ts`, `apps/api/src/lib/security-alert-formats.ts` (+ unit tests); add `safePostJson`/`safePost` to `apps/api/src/lib/ssrf.ts` (+ tests)
- Modify: `apps/api/src/routes/admin-security.ts` (`POST /alerts/test`)
- Test: `apps/api/test/integration/security-alerts.test.ts`

**Interfaces:**
- Produces: `sendAlertsForProject(projectId, now): Promise<void>`; `sendTestAlert(projectId): Promise<{ status: "sent" | "not-configured" | "failed" }>`.
- Produces: `buildAlertRequest(format, alert, target): { url; method: "POST"; headers; body }` for `generic` | `slack` | `ntfy`.
- Produces: `safePost(url, init, { allowPrivate }): Promise<Response>` — resolves and checks the host, `redirect: "manual"`, timeout.

- [ ] Failing unit tests: alert decision — new high flag → included; new low flag → never; count change only → not included; severity raised above `alert_severity` → included; inside the rule's cooldown → held, and the first alert after it reports the accumulated count; one flag → names the subject, several → gives the count and at most 20.
- [ ] Failing unit tests for `buildAlertRequest`: `generic` has `x-timestamp` and an `x-signature` that verifies with the secret; `slack` and `ntfy` match the shapes in their current documentation (cite the doc URL in a comment); no format puts the secret or token in the body.
- [ ] Failing integration tests against a local capture server (allow-private on for the test): one alert per rule for 200 flags; a 500 from the target records a failed delivery with a message-only error and is retried on the next run, stopping at 5; success sets `alert_severity` on the included flags; no address → nothing sent and no error.
- [ ] Failing: a private address is refused at send when the switch is off even if it was saved earlier; a redirect to a private address is not followed; the test endpoint returns `failed` with no network detail; member 403, settings-read-only owner 403, admin non-owner 403.
- [ ] Implement, wire into the detector, remove the Task 6 stub. Commit.

### Task 8: Flags API and retention

**Files:**
- Modify: `apps/api/src/routes/admin-security.ts`, `packages/contract/src/security-detection.ts`
- Create: `apps/api/src/lib/shape-security-flags.ts` (+ unit test)
- Modify: `packages/core/src/lib/security-ledger-purge.ts`
- Test: `apps/api/test/integration/security-flags.test.ts`, extend `security-ledger-purge.test.ts`

**Interfaces:**
- Produces: `GET /flags` (filters `status`, `severity`, `rule`, `subjectType`, `subjectValue`, `since`, `until`; paginated; newest `last_seen_at` first), `GET /flags/:id`, `POST /flags/:id/dismiss` (`{ note? }`), `PATCH /flags/:id` (`{ note }`), `GET /status`.
- Produces: `purgeSecurityLedger` result gains `flags` and `deliveries` counts.

- [ ] Failing tests: 401 anonymous; 403 member; 403 settings-read-only owner on every route; a flag id from another project → 404; unknown query name → 400; dismiss sets `status`, `dismissed_by_id`, `suppress_until = now + 24h`; dismissing a non-open flag → 409 or 400 (pick one, document it); a note over 2,000 chars → 400.
- [ ] Failing: a member-facing read (`GET /users/:id`) for a flagged account contains neither the flag's IP nor its email; `GET /status` reports the last run and the rules that are off or cannot run, with reasons.
- [ ] Failing: the purge deletes flags of every status whose `last_seen_at` is past `SECURITY_EVENT_RETENTION_DAYS`, including open ones, and delivery rows of the same age; younger rows survive.
- [ ] Implement. Commit.

### Task 9: Admin — the Security tab

**Files:**
- Create: `apps/admin/src/routes/SecurityPage.tsx`, `apps/admin/src/routes/security/` (`FlagsView.tsx`, `FlagDetail.tsx`, `LedgerView.tsx`, `DetectorBanner.tsx`), API hooks beside the existing ones
- Modify: the admin router and navigation (where `ModerationPage` and `StewardPage` are registered)
- Test: component tests beside each file

**Interfaces:**
- Consumes: Task 8's endpoints and the two ledger endpoints; `AuthUser.settingsReadonly` from Task 1.

- [ ] Failing component tests: the tab is absent for a settings-read-only user and for a non-admin; Flags shows Open / Dismissed / All with severity and rule filters; a row shows severity, rule name, subject, count, first seen, "still active", and whether it alerted; the detail shows the evidence, links into the Ledger view pre-filtered to the subject and window, a Dismiss button and a note field, and **no** action buttons; the banner shows "last ran N minutes ago", a stale warning, and the "no alert address — nobody will be told" notice.
- [ ] Implement following the Moderation and Steward tabs' structure and components. Commit.

### Task 10: Admin — Settings → Security

**Files:**
- Create: `apps/admin/src/routes/settings/SecurityPanel.tsx` (+ test); Modify: `apps/admin/src/routes/SettingsPage.tsx`

**Interfaces:**
- Consumes: `GET`/`PATCH /settings/security`, `POST /admin/security/alerts/test`.

- [ ] Failing component tests: each rule has on/off, its thresholds and severity; cooldown and the external-sign-in switch are present; choosing a format shows the right fields (generic: URL + secret; Slack: URL; ntfy: URL + optional token); write-only fields show "set" and never a value; the panel states that alerts send IP addresses and emails to the target; "Send test alert" shows sent / not configured / failed; the panel is read-only for a non-owner admin.
- [ ] Implement in the style of `ModeratorPanel.tsx`. Commit.

### Task 11: Docs, propagation, verification

**Files:**
- Modify: `docs/SECURITY.md`, `docs/MANIFEST.md`, `CHANGELOG.md`, `CLAUDE.md`, `ROADMAP.md`, `.env.dev.example`, `.env.selfhost.example`, `.env.prod.example`, the compose files, `docs/CHEAT-SHEET.md`, `docs/TELEMETRY.md`, `docs/PROPAGATION.yaml` if the checker asks

- [ ] `docs/SECURITY.md`: what each rule detects in plain words; that flags hold IPs and emails and who can read them; the alert webhook as the one exception to `requireLedgerReader`, and that Slack/ntfy targets are third parties; a retention row for flags; every item under the spec's "Known limits".
- [ ] `CLAUDE.md`: the cron, the env var, the rule that flag-derived reads go through `requireLedgerReader`, the Status bullet. `ROADMAP.md`: project 2 status, and remove the "reject unknown filter names" follow-up.
- [ ] `pnpm check:propagation --diff <base>` reports nothing missing.
- [ ] Full verification, reporting exact totals: `pnpm -r build && pnpm -r typecheck && pnpm test`; the full api integration suite and the secure-chat suite with `TMPDIR="$HOME/.cache/agora-tmp"`. Known baseline: 3 `oauth.test.ts` callback tests fail without a configured Supabase provider.
- [ ] Set the spec's status line to IMPLEMENTED and list any deviations. Commit.
