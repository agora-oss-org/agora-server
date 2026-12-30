# Signal Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record who did what, from where — discrete rows for auth/security events plus hourly
per-account/per-IP activity counters — from both `@agora/api` and `@agora/secure-chat`, readable by
project admins and purged on a schedule.

**Architecture:** Two new tables (`security_events`, `security_activity_hourly`). Recording code lives
in `@agora/core`: a fire-and-forget event recorder called from handlers, and an app-level middleware
that increments in-memory buckets flushed every 10s by additive upsert (the `apps/api/src/lib/metrics.ts`
pattern). `@agora/api` adds two admin read endpoints and a purge cron.

**Tech Stack:** TypeScript, Hono, Drizzle (`sql` tags), Postgres 15 (`inet`, `NULLS NOT DISTINCT`),
zod, vitest.

**Spec:** `docs/superpowers/specs/2026-12-29-signal-ledger-design.md` (read it first; the parent
brainstorm is `2026-12-29-abuse-defense-brainstorm.md`).

## Global Constraints

- **Pre-flight, before Task 1:** ask Jenova whether per-task commits are authorized for this run.
  The standing rule is *no `git commit` without asking*. If not authorized, skip every "Commit" step
  and leave changes in the working tree. Commits are DCO-signed (`git commit -s`), emoji-prefixed
  like recent history (e.g. `🔒 security(core): …`), and end with the Co-Authored-By line.
- Fresh worktree: `pnpm install && pnpm -r build` first. After editing `packages/contract` or
  `packages/core`, rebuild it (`pnpm --filter @agora-server/contract build`,
  `pnpm --filter @agora/core build`) before the apps see the change.
- Run one integration file with
  `pnpm --filter @agora/api exec vitest run -c vitest.integration.config.ts <name>`
  (`pnpm test:integration -- <name>` runs the whole suite). Prefix `TMPDIR="$HOME/.cache/agora-tmp"`.
- `getDb()` per call site, never hoisted. A fire-and-forget write captures its handle synchronously,
  inside the request scope. Timer-driven flushes use `resolveDbFor(projectId)`.
- All SQL parameterized through Drizzle `sql` tags with explicit casts (`::uuid`, `::inet`, `::timestamptz`).
- Logging: `logger.error("message only")` + `logger.debug({ err }, "same message")`. No IP,
  identifier, or user agent on `info`/`error`. Never `console.*`.
- Never written to the ledger: passwords, tokens, reset codes, request bodies, conversation/group ids.
- `profile_id` columns have **no foreign key** (rows must survive account deletion).
- Migration is hand-authored, idempotent, numbered `0067`; its journal `when` must exceed
  `1784332800000` (use the current epoch ms); it enables RLS on both tables itself.
- A ledger failure never fails a request. There is no off switch.
- Done means `pnpm -r typecheck` and `pnpm test` pass, plus the integration files named below.

## Review Focus

1. **Odd forwarded-address shapes** (IPv4-mapped IPv6 `::ffff:1.2.3.4`, bracketed or `ip:port`
   values, whitespace) — expected: a clean address is stored or `null`; never an insert error. → Task 2.
2. **Hostile user agents** (10 KB string, a NUL byte, missing header) — expected: truncated to 512,
   NUL stripped (Postgres `text` rejects `\u0000`), missing → `null`; the event still lands. → Task 3.
3. **A malformed sign-in body** (the "email" is not an email) — expected: no ledger row ever contains
   that string. → Task 4.
4. **Requests straddling an hour boundary before one flush** — expected: two rows, each in the hour
   the request happened, not the hour of the flush. → Task 5.
5. **A bad filter value on the read API** (`?ip=not-an-ip`, `?profileId=x`, `?since=yesterday`) —
   expected: `400`, never a `500` from a failed cast. → Task 7.

## File Structure

| File | Responsibility |
|---|---|
| `apps/api/drizzle/0067_security_ledger.sql` (+ `meta/_journal.json`) | Tables, indexes, RLS |
| `packages/core/src/db/schema/security.ts` | Drizzle table definitions (exported from `schema/index.ts`) |
| `packages/core/src/lib/client-ip.ts` | `clientIp` (moved) + `ledgerIp` |
| `packages/core/src/lib/security-events.ts` | Event types, row builder, writer, `recordSecurityEvent` |
| `packages/core/src/lib/security-activity.ts` | Route classification, buckets, flush |
| `packages/core/src/middleware/security-activity.ts` | `countActivity()` middleware |
| `packages/core/src/lib/security-ledger-purge.ts` | Retention purge |
| `packages/contract/src/security.ts` | Response types + query schemas |
| `apps/api/src/lib/security-ledger-access.ts` | `requireLedgerReader` gate |
| `apps/api/src/lib/shape-security.ts` | Row → API shapers |
| `apps/api/src/routes/admin-security.ts` | The two read endpoints |
| `apps/api/scripts/purge-security-ledger.mjs` | Standalone purge |

---

### Task 1: Schema, migration, env

**Files:**
- Create: `apps/api/drizzle/0067_security_ledger.sql`, `packages/core/src/db/schema/security.ts`
- Modify: `apps/api/drizzle/meta/_journal.json`, `packages/core/src/db/schema/index.ts`,
  `packages/core/src/lib/env.ts`
- Test: `apps/api/test/integration/security-ledger-schema.test.ts`

**Interfaces — Produces:**
- Tables `securityEvents`, `securityActivityHourly` exported from `@agora/core/db/schema`.
- `env.SECURITY_EVENT_RETENTION_DAYS` (int, default `180`), `env.SECURITY_ACTIVITY_RETENTION_DAYS`
  (int, default `90`); empty string = unset, like the neighbouring vars.

`security_events` columns: `id uuid pk default gen_random_uuid()`, `project_id uuid not null → projects on delete cascade`,
`occurred_at timestamptz not null default now()`, `event_type text not null`,
`outcome text not null check (outcome in ('success','failure'))`, `profile_id uuid`, `ip inet`,
`user_agent text`, `device_id text`, `identifier text`,
`service text not null check (service in ('api','secure-chat'))`, `detail jsonb not null default '{}'`.
`event_type` carries a check constraint over the 15 values of `SECURITY_EVENT_TYPES` (Task 3).
Indexes: `(project_id, occurred_at desc)`, `(project_id, profile_id, occurred_at desc)`,
`(project_id, ip, occurred_at desc)`, and `(project_id, identifier, occurred_at desc) where identifier is not null`.

`security_activity_hourly` columns: `project_id uuid not null → projects cascade`, `hour timestamptz not null`,
`profile_id uuid`, `ip inet`, `route_class text not null`, `is_write boolean not null`, and
`requests`, `denied`, `not_found`, `rate_limited`, `errors` — each `bigint not null default 0`.
Uniqueness: `create unique index … on (project_id, hour, profile_id, ip, route_class, is_write) nulls not distinct`.
Extra indexes: `(project_id, profile_id, hour desc)`, `(project_id, ip, hour desc)`.

In Drizzle, declare `ip` with a `customType` named `inet` (string in/out).

- [ ] **Step 1: Write the failing test** — `security-ledger-schema.test.ts`:
  - `pg_class.relrowsecurity` is `true` for both tables.
  - Two identical `insert … on conflict (project_id, hour, profile_id, ip, route_class, is_write) do update set requests = security_activity_hourly.requests + excluded.requests`
    statements with `profile_id` and `ip` both `null` leave **one** row with `requests = 2`.
  - Inserting a `security_events` row with a random `profile_id` that matches no profile succeeds.
  - `event_type = 'nonsense'` is rejected.
- [ ] **Step 2: Run it** — expect FAIL (`relation "security_events" does not exist`).
- [ ] **Step 3: Write the migration, journal entry, schema file, and env vars.**
- [ ] **Step 4:** `pnpm --filter @agora/core build && pnpm db:migrate`, re-run the test — expect PASS.
- [ ] **Step 5: Commit** (if authorized).

### Task 2: Client IP in core

**Files:**
- Create: `packages/core/src/lib/client-ip.ts`, `packages/core/src/lib/client-ip.test.ts`
- Modify: `apps/api/src/lib/rate-limit.ts` (delete the local `clientIp`, re-export from core)

**Interfaces — Produces:**
- `clientIp(xff: string | undefined, realIp: string | undefined, trustedHops: number): string` — moved verbatim, behaviour unchanged (still returns `"unknown"`).
- `ledgerIp(xff: string | undefined, realIp: string | undefined, trustedHops: number): string | null`

`ledgerIp` takes `clientIp`'s result and returns it only if `node:net` `isIP()` accepts it after
normalising: trim; strip surrounding `[]`; strip a trailing `:port` from an IPv4 value; unwrap
`::ffff:a.b.c.d` to `a.b.c.d`. Anything else → `null`. No socket-peer fallback.

- [ ] **Step 1: Write the failing tests** (`trustedHops = 1` unless stated):
  - `ledgerIp("203.0.113.7", undefined, 1)` → `"203.0.113.7"`
  - `ledgerIp("1.1.1.1, 203.0.113.7", undefined, 1)` → `"203.0.113.7"` (left-most client value ignored)
  - `ledgerIp("2001:db8::1", undefined, 1)` → `"2001:db8::1"`
  - `ledgerIp("::ffff:203.0.113.7", undefined, 1)` → `"203.0.113.7"`
  - `ledgerIp("[2001:db8::1]", undefined, 1)` → `"2001:db8::1"`
  - `ledgerIp("203.0.113.7:54321", undefined, 1)` → `"203.0.113.7"`
  - `ledgerIp(undefined, undefined, 1)` → `null`
  - `ledgerIp("203.0.113.7", undefined, 2)` → `null` (short chain)
  - `ledgerIp("not-an-ip", undefined, 1)` → `null`; `ledgerIp("unknown", undefined, 1)` → `null`
  - `clientIp(undefined, undefined, 1)` → `"unknown"` (unchanged)
- [ ] **Step 2: Run** `pnpm --filter @agora/core test -- client-ip` — expect FAIL.
- [ ] **Step 3: Implement; switch the api file to a re-export.**
- [ ] **Step 4: Run** the core test and `pnpm --filter @agora/api test -- rate-limit` — expect PASS.
- [ ] **Step 5: Commit** (if authorized).

### Task 3: Event recorder

**Files:**
- Create: `packages/core/src/lib/security-events.ts`, `packages/core/src/lib/security-events.test.ts`
- Test: `apps/api/test/integration/security-events.test.ts`

**Interfaces — Consumes:** `ledgerIp` (Task 2), `securityEvents` (Task 1).

**Interfaces — Produces:**
```ts
export const SECURITY_EVENT_TYPES = [
  "signup", "signup_rejected", "login", "logout", "oauth_login", "external_login",
  "token_refresh", "token_reuse_detected", "password_change", "password_reset_request",
  "password_reset_complete", "email_verify", "verification_email_request",
  "account_deletion_request", "account_deletion_complete",
] as const; // 15 values — the Task 1 check constraint lists exactly these
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];
export type SecurityService = "api" | "secure-chat";
export type SecurityDetail = Record<string, string | number | boolean | null>;
export interface SecurityEventInput {
  type: SecurityEventType; outcome: "success" | "failure";
  profileId?: string | null; identifier?: string | null; detail?: SecurityDetail;
}
export interface SecurityEventRow {
  projectId: string; eventType: SecurityEventType; outcome: "success" | "failure";
  profileId: string | null; ip: string | null; userAgent: string | null; deviceId: null;
  identifier: string | null; service: SecurityService; detail: SecurityDetail;
}
export const DETAIL_KEYS: Record<SecurityEventType, readonly string[]>;
export function buildSecurityEventRow(
  ctx: { projectId: string; ip: string | null; userAgent: string | undefined; service: SecurityService },
  input: SecurityEventInput): SecurityEventRow;
/** Awaitable core. Resolves false on failure; never throws. */
export function writeSecurityEvent(db: Db, row: SecurityEventRow): Promise<boolean>;
/** Fire-and-forget wrapper for handlers. Never throws, never awaited. */
export function recordSecurityEvent(c: Context<{ Variables: Variables }>, input: SecurityEventInput, service?: SecurityService): void;
```
`DETAIL_KEYS`: `login: ["reason","method"]`, `signup: ["method","confirmationRequired"]`,
`signup_rejected: ["reason"]`, `oauth_login: ["provider","newAccount"]`, `external_login: ["newAccount"]`,
`email_verify: ["type"]`, `account_deletion_complete: ["mode"]`, all others `[]`.

Builder rules: `userAgent` → strip `\u0000`, trim, cut to 512 chars, empty → `null`. `identifier` →
strip `\u0000`, trim, lower-case, cut to 320, empty → `null`. `detail` → keep only keys in
`DETAIL_KEYS[type]`; string values strip `\u0000` and cut to 200. `deviceId` always `null`.

`recordSecurityEvent` reads `c.var.projectId` (returns silently if absent), computes
`ledgerIp(...)` from the `x-forwarded-for` / `x-real-ip` headers and `env.RATE_LIMIT_TRUSTED_HOPS`,
calls `getDb()` synchronously, then `void writeSecurityEvent(db, row)`. On write failure:
`logger.error("recording security event failed")` + `logger.debug({ err }, …)`.

- [ ] **Step 1: Write the failing unit tests** for `buildSecurityEventRow`:
  - a 10 000-char user agent → length `512`; `"a\u0000b"` → `"ab"`; `undefined` → `null`
  - identifier `"  Jane@Example.COM "` → `"jane@example.com"`
  - `detail: { reason: "invalid-credentials", password: "x" }` on `login` → `{ reason: "invalid-credentials" }`
  - `deviceId` is `null`
- [ ] **Step 2: Write the failing integration tests:**
  - `writeSecurityEvent` with a valid row resolves `true` and the row is readable with matching fields.
  - `writeSecurityEvent` with `projectId` set to a random uuid (FK violation) resolves `false` and does not throw.
- [ ] **Step 3: Run both** — expect FAIL (module not found).
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run both** — expect PASS.
- [ ] **Step 6: Commit** (if authorized).

### Task 4: Wire the event sites

**Files:**
- Modify: `apps/api/src/routes/auth.ts`, `apps/api/src/routes/misc.ts` (OAuth callback, ~line 108),
  `apps/api/src/lib/tokens.ts`
- Test: `apps/api/test/integration/security-events-auth.test.ts`

**Interfaces — Consumes:** `recordSecurityEvent` (Task 3).

**Interfaces — Produces:**
`rotateRefreshToken(projectId: string, raw: string, onReuse?: (profileId: string) => void)` — the
callback is invoked at both existing "reuse detected" branches, before the throw.

First `grep -rn "mintSession\|rotateRefreshToken" apps/api/src` and confirm every caller is in this table; add any that are not.

| Site | Event | Outcome | Carries |
|---|---|---|---|
| `/sign-up` webhook rejection | `signup_rejected` | failure | identifier; `reason: "webhook"` |
| `/sign-up` confirmation required | `signup` | success | identifier; `confirmationRequired: true` |
| `/sign-up` session returned | `signup` | success | profileId, identifier; `confirmationRequired: false` |
| `/sign-in` bad credentials | `login` | failure | identifier; `reason: "invalid-credentials"` |
| `/sign-in` success | `login` | success | profileId; `method: "password"` |
| `/sign-out` | `logout` | success | profileId if known |
| `/request-new-access-token` success | `token_refresh` | success | profileId |
| `onReuse` callback | `token_reuse_detected` | failure | profileId |
| `/change-password` | `password_change` | success | profileId |
| `/request-password-reset` | `password_reset_request` | success | identifier |
| `/reset-password` | `password_reset_complete` | success | profileId if resolved |
| `/verify-email` | `email_verify` | success | `type` |
| `/send-verification-email` | `verification_email_request` | success | identifier |
| `/request-account-deletion` | `account_deletion_request` | success | profileId |
| `/confirm-account-deletion` | `account_deletion_complete` | success | profileId; `mode` |
| `/verify-external-user` session returned | `external_login` | success | profileId |
| OAuth callback session minted | `oauth_login` | success | profileId; `provider` |

The identifier is taken only from the zod-parsed body, after `parseBody` succeeds.

Because the recorder is fire-and-forget, tests poll for the row (a small `eventually()` helper, up to ~2s).

- [ ] **Step 1: Write the failing integration tests** (native-auth project, as `native-auth.test.ts` sets up):
  - wrong password → one `login`/`failure` row: `identifier` = the email, `profile_id` null, `detail.reason = "invalid-credentials"`
  - correct password → one `login`/`success` row with the profile id
  - sign-up → a `signup` row; refresh → a `token_refresh` row; change-password → `password_change`
  - replaying a spent refresh token past grace → a `token_reuse_detected` row with the profile id
  - request with `x-forwarded-for: 203.0.113.9` → the row's `ip` is `203.0.113.9`; no header → `ip` null
  - **Review Focus 3:** sign-in with `email: "hunter2-not-an-email"` → `400`, and
    `select count(*) from security_events where identifier ilike '%hunter2%' or detail::text ilike '%hunter2%'` is `0`
  - no `security_events` row's `detail::text` contains the password used in the test
  - hard account deletion → that profile's earlier rows still exist afterwards
  - with `writeSecurityEvent` forced to fail (spy resolves `false` / throws inside), sign-in still returns `200`
- [ ] **Step 2: Run** — expect FAIL (no rows).
- [ ] **Step 3: Add the calls and the `onReuse` parameter.**
- [ ] **Step 4: Run** this file plus `auth-tokens` and `native-auth` — expect PASS.
- [ ] **Step 5: Commit** (if authorized).

### Task 5: Activity counters (api)

**Files:**
- Create: `packages/core/src/lib/security-activity.ts`, `…/security-activity.test.ts`,
  `packages/core/src/middleware/security-activity.ts`
- Modify: `apps/api/src/app.ts` (mount), `apps/api/src/index.ts` (start flush),
  `apps/api/src/lib/telemetry.ts` (drop counter)
- Test: `apps/api/test/integration/security-activity.test.ts`

**Interfaces — Consumes:** `ledgerIp`, `securityActivityHourly`.

**Interfaces — Produces:**
```ts
export const ROUTE_CLASSES = ["auth","oauth","entities","comments","public","users","follows",
  "connections","spaces","events","chat","collections","db","app-notifications","reports","search",
  "storage","admin","steward","roles","social","push-notifications","match","secure-chat","other"] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];
export const MAX_ACTIVITY_BUCKETS = 50_000;
export const ACTIVITY_FLUSH_INTERVAL_MS = 10_000;
/** "/v7/<uuid>/<seg>/…" or "/v7/<seg>/…" → seg if in ROUTE_CLASSES, else "other". */
export function routeClass(path: string): RouteClass;
/** UUID-shaped first segment after /v7, else null. */
export function projectIdFromPath(path: string): string | null;
export interface ActivitySample { projectId: string; profileId: string | null; ip: string | null;
  routeClass: RouteClass; isWrite: boolean; status: number; at?: Date }
export function recordActivity(s: ActivitySample): void;
export function flushSecurityActivity(): Promise<void>;
export function startSecurityActivityFlush(): void;
export function setActivityDropHook(fn: (dropped: number) => void): void;
export function _activityBucketCount(): number; export function _resetSecurityActivity(): void;
// middleware/security-activity.ts
export function countActivity(): MiddlewareHandler<{ Variables: Variables }>;
```

Bucket key = project, hour (truncated from `at ?? new Date()`), profile, ip, class, write flag.
Counters: `requests` always; `denied` on 401/403; `not_found` on 404; `rate_limited` on 429; `errors` on ≥500.
When the map is at `MAX_ACTIVITY_BUCKETS` and the key is new: trigger `void flushSecurityActivity()`,
drop the sample, call the drop hook, and emit one `logger.error("security activity buckets full — dropping")`
per flush interval at most. Existing keys still increment.

`flushSecurityActivity` mirrors `flushMetrics` exactly: snapshot-and-clear, per-bucket try/catch,
`resolveDbFor(projectId)`, additive upsert on the Task 1 unique key, FK violation / unresolvable
project → drop, other errors → merge back.

`countActivity()` runs after `next()` in a `finally`: project =
`c.var.projectId ?? c.var.auth?.projectId ?? projectIdFromPath(c.req.path)`; none → return.
`isWrite` = method not `GET`/`HEAD`/`OPTIONS`. Skip `OPTIONS` entirely.
Mount in `apps/api/src/app.ts` on `/v7/*` immediately **before** the `rateLimit` line.
In `telemetry.ts` add a counter `agora_security_activity_dropped_total` and wire it via `setActivityDropHook`.

- [ ] **Step 1: Write the failing unit tests:**
  - `routeClass("/v7/11111111-1111-1111-1111-111111111111/entities/abc")` → `"entities"`;
    `routeClass("/v7/connections/x")` → `"connections"`; `routeClass("/v7/<uuid>/wat")` → `"other"`
  - `projectIdFromPath("/v7/connections")` → `null`
  - three samples, same key → `_activityBucketCount() === 1`
  - **Review Focus 4:** two samples identical except `at` = `10:59:59Z` and `11:00:01Z` → `_activityBucketCount() === 2`
  - status mapping: 403 → denied, 404 → not_found, 429 → rate_limited, 503 → errors (assert via a flush against a stub or exported snapshot helper)
  - filling to `MAX_ACTIVITY_BUCKETS` then adding a new key: count stays at the cap and the drop hook fires with `1`
- [ ] **Step 2: Write the failing integration tests:**
  - 3 authed `GET /entities` + 1 `POST` with `x-forwarded-for: 203.0.113.9`, then `await flushSecurityActivity()`
    → a row `(profile, 203.0.113.9, entities, false)` with `requests = 3` and a row with `is_write = true`, `requests = 1`
  - two more GETs + a second flush → that row's `requests = 5`
  - a request to an unknown entity id → `not_found = 1`
  - with `RATE_LIMIT_MAX` forced low for the test, the over-limit request → `rate_limited ≥ 1`
  - `recordActivity` for a random-uuid project, then flush → no throw, `_activityBucketCount() === 0`
- [ ] **Step 3: Run both** — expect FAIL.
- [ ] **Step 4: Implement, mount, start the flush in `index.ts`.**
- [ ] **Step 5: Run both** — expect PASS.
- [ ] **Step 6: Commit** (if authorized).

### Task 6: Secure-chat wiring

**Files:**
- Modify: `apps/secure-chat/src/app.ts`, `apps/secure-chat/src/index.ts`,
  `apps/secure-chat/README.md`, `docs/SECURE_CHAT.md`
- Test: `apps/secure-chat/test/integration/secure-chat-activity.test.ts`

**Interfaces — Consumes:** `countActivity`, `startSecurityActivityFlush`, `flushSecurityActivity` (Task 5).

Mount `countActivity()` on `/v7/*` after `requestLog`; start the flush in the entrypoint. Every
secure-chat path classifies as `"secure-chat"` — do not add finer classes. Replace both
"no metering (secure chat is private by design)" comments with wording that says: no product
metering and no content visibility, but security activity counts (account, IP, hourly volume) are
recorded. State the same in the two docs.

- [ ] **Step 1: Write the failing test:** drive a few authed secure-chat requests (reuse
  `secure-helpers.ts`), flush, then assert a `security_activity_hourly` row exists with
  `route_class = 'secure-chat'` for that profile, and that
  `select count(*) from security_activity_hourly where project_id = $p and route_class <> 'secure-chat'` is `0`.
  Assert no column of any row for the project contains the test's conversation/group id.
- [ ] **Step 2: Run** `pnpm test:integration:secure-chat` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** (if authorized).

### Task 7: Read API

**Files:**
- Create: `packages/contract/src/security.ts`, `apps/api/src/lib/security-ledger-access.ts`
  (+ `.test.ts`), `apps/api/src/lib/shape-security.ts` (+ `.test.ts`), `apps/api/src/routes/admin-security.ts`
- Modify: `packages/contract/src/index.ts`, `apps/api/src/routes/admin.ts` (mount at `/security`)
- Test: `apps/api/test/integration/security-ledger-read.test.ts`

**Interfaces — Produces:**
```ts
// contract
export interface SecurityEvent { id: string; occurredAt: string; type: string; outcome: "success" | "failure";
  profileId: string | null; ip: string | null; userAgent: string | null; deviceId: string | null;
  identifier: string | null; service: "api" | "secure-chat"; detail: Record<string, unknown> }
export interface SecurityActivity { hour: string; profileId: string | null; ip: string | null;
  routeClass: string; isWrite: boolean; requests: number; denied: number; notFound: number;
  rateLimited: number; errors: number }
export const securityEventsQuerySchema;   // type?, outcome?, profileId? (uuid), ip? (z.string().ip()),
                                          // identifier? (max 320, lower-cased), since?, until? (ISO datetime)
export const securityActivityQuerySchema; // profileId?, ip?, routeClass? (enum), since?, until?
// api
export function requireLedgerReader(c: Context<{ Variables: Variables }>): void;
export function shapeSecurityEvent(row): SecurityEvent;
export function shapeSecurityActivity(row): SecurityActivity;
```
`requireLedgerReader` = `requireProjectAdmin(c)`, then if `c.var.auth?.settingsReadonly` throw
`Errors.forbidden("security/ledger-denied", "This account cannot read the security ledger")`.

Routes (`requireAuth` + `requireLedgerReader`), always filtered by `c.var.projectId`, standard
`{ data, pagination }` via `readPagination`/`paginate`:
- `GET /v7/:projectId/admin/security/events` — newest first by `occurred_at`.
- `GET /v7/:projectId/admin/security/activity` — newest first by `hour`.

Query strings are validated with the zod schemas before any SQL is built.

- [ ] **Step 1: Write the failing unit tests:** `requireLedgerReader` throws for a member, throws
  `security/ledger-denied` for `{ isProjectOwner: true, settingsReadonly: true }`, passes for an
  admin, an owner, and an operator. Shapers emit ISO strings and camelCase keys.
- [ ] **Step 2: Write the failing integration tests:**
  - admin lists events; `?type=login&outcome=failure`, `?ip=203.0.113.9`, `?profileId=…`, `?since=…` each narrow correctly
  - plain member → `403` on both endpoints; unauthenticated → `401`
  - settings-read-only owner → `403 security/ledger-denied` on both
  - admin of project A, requesting project B's path → no access to B's rows (403/404 per the auth wall's `pid` binding), and A's listing never contains a B row
  - **Review Focus 5:** `?ip=not-an-ip`, `?profileId=x`, `?since=yesterday`, `?type=nonsense` → `400` each
  - a member-facing read (`GET /users/:id` for a user with ledger rows) contains none of the ledger's IP or identifier values
- [ ] **Step 3: Run** — expect FAIL.
- [ ] **Step 4: Implement** (rebuild contract first).
- [ ] **Step 5: Run** unit + integration — expect PASS.
- [ ] **Step 6: Commit** (if authorized).

### Task 8: Retention purge

**Files:**
- Create: `packages/core/src/lib/security-ledger-purge.ts`, `apps/api/scripts/purge-security-ledger.mjs`
- Modify: `apps/api/src/app.ts` (cron route beside `purge-tokens`)
- Test: `apps/api/test/integration/security-ledger-purge.test.ts`

**Interfaces — Produces:**
`purgeSecurityLedger(now?: Date): Promise<{ events: number; activity: number }>` — deletes
`security_events` with `occurred_at` older than `SECURITY_EVENT_RETENTION_DAYS` and
`security_activity_hourly` with `hour` older than `SECURITY_ACTIVITY_RETENTION_DAYS`.
`POST /internal/cron/purge-security-ledger` uses the existing `cronGuard` and logs
`logger.info({ result }, "cron: security ledger purged")`. Model the script on `scripts/purge-tokens.mjs`.

- [ ] **Step 1: Write the failing tests:** rows dated 181 days and 179 days ago → only the older
  event is deleted; activity rows at 91 and 89 days → only the older is deleted; the cron route
  returns `401` with a wrong secret and the counts with the right one.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** (if authorized).

### Task 9: Docs, propagation, full verification

**Files:** `CHANGELOG.md`, `docs/SECURITY.md`, `docs/MANIFEST.md`, `.env.dev.example`,
`.env.selfhost.example`, `.env.prod.example`, compose files, `ROADMAP.md`, `CLAUDE.md`, wiki mirrors.

- [ ] **Step 1:** `CHANGELOG.md` → `[Unreleased]` / `Added`: the ledger, the two endpoints, the cron,
  the two env vars, and that secure-chat now records activity counts.
- [ ] **Step 2:** `docs/SECURITY.md` → new section "What Agora records about requests": the columns
  of both tables in plain words, retention defaults, who can read it (project admins; never
  settings-read-only logins), that secure-chat contributes counts only, and that ledger IPs are only
  as trustworthy as the proxy that sets `X-Forwarded-For` (link §2). Note that deployers should
  reflect this in their privacy notice.
- [ ] **Step 3:** `docs/MANIFEST.md` → the two admin endpoints as an Agora extension, with query
  parameters and response shapes.
- [ ] **Step 4:** Run `pnpm check:propagation --diff root` in `apps/api` and resolve every obligation
  it lists (env examples ×3, compose ×3, docs, wiki) — or run `/propagate`.
- [ ] **Step 5:** `ROADMAP.md` (ledger → shipped), `CLAUDE.md` (cron list, env list, a line under
  Status, and the `clientIp` move).
- [ ] **Step 6: Verify:** `pnpm -r build && pnpm -r typecheck && pnpm test`, then
  `TMPDIR="$HOME/.cache/agora-tmp" pnpm test:integration` and `pnpm test:integration:secure-chat`.
  Expected: all pass. If unrelated integration files fail, compare against a merge-base run and check
  dev `.env` drift before suspecting this branch.
- [ ] **Step 7: Commit** (if authorized).
