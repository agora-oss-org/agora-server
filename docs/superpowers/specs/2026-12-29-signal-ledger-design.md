# Signal Ledger — Design

> **Status:** IMPLEMENTED (branch `worktree-signal-ledger`) — plan:
> `docs/superpowers/plans/2026-12-29-signal-ledger.md`. Project 1 of 4 from
> [`2026-12-29-abuse-defense-brainstorm.md`](2026-12-29-abuse-defense-brainstorm.md).
> As-built behaviour and known limits: [`docs/SECURITY.md`](../../SECURITY.md#-what-agora-records-about-requests).

## Deviations from this design

- **Path fallback limited to known projects.** A project id read from the URL alone (a 429 before
  resolution) is counted only if this process has already resolved that project; otherwise made-up ids
  could fill the bucket map.
- **Suspended requests keep their account.** The auth layer exposes the verified id of a suspended account
  as `ledgerProfileId`, used only by the ledger. Root-mounted `/v7/connections…` requests from suspended
  accounts are still not counted.
- **The settings-read-only cap now covers role and steward grants/revokes.** Otherwise the demo owner could
  grant `admin` to a second account and read the ledger through it.
- **Another project's token is recorded with no account.** The account is stored only when the token's project
  is absent or is the request's project, in the activity counts and on `logout`.
- **A sign-out that ended nothing is not recorded** unless the caller is authenticated; otherwise anyone could
  add rows for free. Without a valid access token, the account comes from the revoked refresh token.
- **`oauth_login` / `external_login` details gained `newAccount`**, and `oauth_login` also `flow`
  (`signin` | `link`).
- **A crash can lose more than one flush interval of counts** if the database has been unreachable: unwritten
  counts are kept in memory until a write succeeds.

Items are marked **[Decided]** (Jenova's call) or **[Call]** (Claude's choice, open to correction).

## Intent

Agora is pre-production and today records nothing about *who* made a request: no IP, user agent, or
device identifier is stored anywhere, and request logs carry method/path/status/duration only. If
500 accounts registered from one network overnight, nothing would notice, and afterwards there would
be nothing to investigate with.

The signal ledger is the recording layer. It does not detect, alert, or act — it makes sure the
evidence exists so that detection (project 2), actions (project 3), and account linking (project 4)
have something to work on. It is the foundation the other three stand on.

- **[Decided]** Protection outranks privacy: IPs, user agents, and behaviour are recorded in full.
- **[Decided]** Approach C: discrete rows for security events **plus** hourly activity counters.
- **[Decided]** Secure-chat **metadata is counted** (which account, from which IP, how many requests
  per hour). Message contents are never recorded — the server cannot read them. This deliberately
  reverses the service's current "no metering (secure chat is private by design)" stance for
  metadata only.

## Goals

1. Every authentication-related event is recorded with who, from where, and the outcome — including
   failures, where there is no account yet.
2. Every request is *counted* (not stored) per account and per IP per hour, by kind of activity, so
   scraping, write bursts, enumeration, and rate-limit pressure are visible.
3. Both `@agora/api` and `@agora/secure-chat` feed the same ledger.
4. A project admin can read the ledger through the API (the admin UI tab is project 2).
5. Old rows are purged on a schedule.

## Non-goals

- Detection rules, flags, scoring, alerting, or any automatic action (projects 2 and 3).
- The admin "Security" tab and settings panel (project 2). Only the read API ships here.
- Collecting a device identifier from the SDK (project 4). The column is reserved, always null for now.
- Network-owner (ASN) / VPN / datacenter lookup. The raw IP is kept, so this can be added and
  back-filled later.
- Fixing the rate limiter's off-by-default and `"unknown"`-bucket problems (project 3; see the
  brainstorm's *Inherited obligations*). The ledger must simply not inherit the `"unknown"` bug.
- socket.io handshake recording (both services). Follow-up.
- Account linking of any kind.

## Anti-goals

The ledger has failed, even if it technically works, if any of these happen:

- A request is slower because of it, or a login fails because the ledger write failed.
- An IP, attempted email, or user agent appears in an `info`/`error` log line, an error response, or
  any member-facing API response.
- A flood of distinct IPs can grow process memory without bound.
- Ledger rows disappear when the account they describe is deleted.
- A password, token, reset code, or request body is ever written to it.
- One project's admin can read another project's ledger.

## Constraints

- **Kernel placement.** Recording code lives in `packages/core` (`@agora/core`), since both services
  use it. `apps/api` gets a thin re-export shim if needed, per the existing convention.
- **Request-scoped DB.** Use `getDb()` / `resolveDbFor(projectId)` per call; never hoist a handle.
  A fire-and-forget write must capture its handle while still inside the request scope. The flush
  timer runs outside any request and must resolve per project the way `lib/metrics.ts` does.
- **Migrations are hand-authored** (`db:generate` is unreliable in this repo). Next number is `0067`.
  Its journal `when` must be greater than the current journal maximum, or the migrator skips it.
- **New tables ship their own RLS deny-all** in the creating migration (the `0017` guard is not
  retroactive).
- **Schema source of truth** is `packages/core/src/db/schema/*.ts`; add the tables there too.
- **Logging policy.** `info`/`error` are message-only. Raw errors go on `debug`. No ledger field
  values in `info`/`error`.
- **Tests ship with the change** (unit + integration), negatives included; `pnpm -r typecheck` and
  `pnpm test` must pass.
- **Contract.** Shared response types and zod schemas live in `packages/contract`; the new endpoints
  are an Agora extension and are documented in `docs/MANIFEST.md`.
- **Propagation.** New env vars and the cron endpoint have mirrors (`.env.*.example` ×3, compose ×3,
  docs, wiki) — consult `docs/PROPAGATION.yaml` / run `/propagate`.

## Approaches

| | A. Events only | B. Log every request | C. Events + hourly counters |
|---|---|---|---|
| What is stored | One row per security event | One row per API call | Event rows, plus per-account/per-IP hourly totals |
| Sees scraping / bursts | No | Yes | Yes |
| Hot-path cost | Negligible | A DB write per request | None (in-memory, flushed) |
| Storage | Small | Largest table in the DB | Small–moderate |
| Loses on crash | Nothing | Nothing | Up to one flush interval of counts |

**[Decided] C.** A cannot see scraping, a named threat. B pays a permanent storage and latency cost
for detail nothing will read. C's counters also supply the "activity rhythm" signal project 4 needs.

## Design

### Two tables

**`security_events`** — one row per discrete event.

| Column | Notes |
|---|---|
| `id` | uuid |
| `project_id` | FK → `projects`, cascade |
| `occurred_at` | timestamptz |
| `event_type` | text, constrained to the list below |
| `outcome` | `success` \| `failure` |
| `profile_id` | uuid, nullable, **no foreign key** — must survive account deletion |
| `ip` | `inet`, nullable (null when no trustworthy IP; never the string `"unknown"`) |
| `user_agent` | text, nullable, truncated (≈512 chars) |
| `device_id` | text, nullable — reserved for project 4, always null now |
| `identifier` | text, nullable — the attempted email, lower-cased and length-capped; present on events where no account is resolved (failed login, reset request, signup) |
| `service` | `api` \| `secure-chat` |
| `detail` | jsonb, small and typed per event (e.g. failure reason code, auth method, provider name) |

Indexes to serve "by time", "by account", "by IP", and "by identifier" within a project.

**Event types (v1)**

- `signup`, `signup_rejected` (validation webhook said no)
- `login` (success / failure), `logout`
- `oauth_login`, `external_login` (`verify-external-user`)
- `token_refresh`, `token_reuse_detected` (a replayed refresh token — a strong takeover signal that
  `lib/tokens.ts` already detects)
- `password_change`, `password_reset_request`, `password_reset_complete`
- `email_verify`, `verification_email_request`
- `account_deletion_request`, `account_deletion_complete`

The builder must enumerate every caller of `mintSession` / `rotateRefreshToken` (including the OAuth
callback in `routes/misc.ts`) so that no session-creating path is missed.

**`security_activity_hourly`** — running totals, one row per
`(project_id, hour, profile_id, ip, route_class, is_write)`.

| Column | Notes |
|---|---|
| `project_id`, `hour` | hour boundary, UTC |
| `profile_id` | nullable (anonymous / pre-auth), no FK |
| `ip` | `inet`, nullable |
| `route_class` | the domain segment after the project id: `entities`, `comments`, `chat`, `search`, `users`, `auth`, `public`, `storage`, … (a fixed list; anything else → `other`) |
| `is_write` | false for `GET`/`HEAD`, true otherwise |
| `requests` | total |
| `denied` | 401 + 403 responses |
| `not_found` | 404 responses (enumeration signal) |
| `rate_limited` | 429 responses |
| `errors` | 5xx responses |

`profile_id` and `ip` are nullable parts of the uniqueness key; the builder picks the mechanism
(`NULLS NOT DISTINCT`, available on the Postgres 15 the project runs, or a sentinel).

### Recording events

- A single helper in core, called from the handlers at each event site, builds the row from the
  request context (project, IP, user agent, service) plus what the handler knows (type, outcome,
  account, identifier, detail).
- **[Call]** The write is **fire-and-forget and never throws**: on failure it emits
  `logger.error("recording security event failed")` plus a `debug` line with the error, and the
  request proceeds. A login never fails because the ledger is down.
- Provide an awaitable core function with a thin non-awaiting wrapper, so tests can await the write
  (the pattern used for chat push fan-out).
- `token_reuse_detected` originates inside `lib/tokens.ts`, which has no request context; the builder
  chooses whether the route catches and records, or context is passed in.
- **[Call]** The attempted email is stored as typed (lower-cased), not hashed: an admin needs to see
  which account is being targeted, and the body is already zod-validated as an email, which limits
  the chance of a mistyped password landing there.
- `detail` is built from an allowlist of keys per event type — never spread from a request body.

### Counting activity

- A middleware in core, mounted app-wide on `/v7/*`. In `@agora/api` it sits **outside** the rate
  limiter so 429s are counted. (`@agora/secure-chat` has no rate limiter today, so `rate_limited`
  is always 0 there.) It does its work after `next()`: reads status, the resolved project,
  and the authenticated account if any, and increments an in-memory bucket. No I/O on the request.
- Project id comes from the resolved request context; if the request was rejected before resolution
  (e.g. a 429), fall back to the UUID-shaped path segment. Root-mounted connections routes derive the
  project from the authenticated user. No project → not counted.
- A timer flushes buckets to the table with an **additive upsert**, mirroring `lib/metrics.ts`:
  on failure the snapshot is merged back; a foreign-key violation (unknown project id from the path
  fallback) drops that bucket instead of retrying forever.
- **Bounded memory.** The bucket map is keyed partly by attacker-chosen values (IP). It has a hard
  entry cap; reaching it triggers an early flush, and if still full, new keys are dropped and counted
  in an OTel instrument and a single rate-limited `error` log line. It never grows without limit.
- **[Call]** Flush interval ~10s, matching `metrics.ts`. A crash loses at most that window of
  *counts*; events are unaffected.

### Secure chat

- `@agora/secure-chat` mounts the counting middleware and starts the flush timer in its entrypoint.
  It contributes **counters only** in v1: none of the v1 event types originate there, so no
  `service = 'secure-chat'` event rows are expected yet (the column exists for later).
- The two "no metering (secure chat is private by design)" comments in `apps/secure-chat/src/app.ts`
  are rewritten to say what is true after this change: no *product* metering and no content
  visibility, but security activity counts are recorded.
- `docs/SECURE_CHAT.md` and `apps/secure-chat/README.md` state the same, plainly: the delivery
  service is blind to content, not to who connects and how often.
- `route_class` for this service is coarse (`secure-chat`, or a small fixed set of its sub-routes) —
  never anything that identifies a conversation or group. Conversation/group ids must not appear in
  the ledger.

### Client IP

- `clientIp()` moves from `apps/api/src/lib/rate-limit.ts` into core (api keeps a re-export).
- The ledger uses a wrapper that returns `null` unless the value parses as a real IPv4/IPv6 address.
  `"unknown"`, garbage, and short forwarded chains all become `null`.
- The rate limiter's own behaviour is unchanged in this project.
- **[Call]** No fallback to the socket peer address. With no forwarded header the IP is `null`:
  behind a proxy that fails to set the header, the peer would be the proxy itself and every row
  would falsely share one address — a wrong value is worse than a missing one.
- **[Call]** A service exposed directly (no proxy) will record whatever forwarded header the client
  sends, exactly as the rate limiter already trusts it. That is the existing deployment contract
  ("only expose the API through the proxy", `docs/SECURITY.md` §2); the new `SECURITY.md` section
  must restate that ledger IPs are only as trustworthy as the edge that sets the header.

### Reading the ledger

Two endpoints under the existing admin router, both `requireProjectAdmin`, both scoped to the
request's project, both paginated with the standard `{ data, pagination }` envelope:

- `GET /v7/:projectId/admin/security/events` — filters: `type`, `outcome`, `profileId`, `ip`,
  `identifier`, `since`, `until`.
- `GET /v7/:projectId/admin/security/activity` — filters: `profileId`, `ip`, `routeClass`, `since`,
  `until`.

Rows are shaped (camelCase, ISO dates) through shapers with types in `packages/contract`. All filter
inputs are zod-validated and bound as parameters.

**[Call]** Project admins (not only the platform operator) may read IPs and attempted emails for
their own project. It is their community's evidence. Network-level *controls* stay operator-only when
they arrive in project 3.

**[Call]** **Settings-read-only principals are denied both endpoints** (`c.var.auth.settingsReadonly`
→ `403`). The shared public demo login (`demo-admin@agora-oss.org`) is a seeded project owner with a
published password; without this gate anyone on the internet could page through every visitor's IP,
user agent, and attempted sign-in email. `assertSettingsWritable` only covers writes, so this is a
new, explicit read gate with its own negative test. Any future ledger-derived read (flags, evidence)
must apply the same gate.

### Retention

- A secret-gated cron endpoint (`/internal/cron/purge-security-ledger`) plus a standalone
  `scripts/*.mjs`, like the existing purge crons.
- **[Call]** Defaults: events kept 180 days, hourly activity 90 days, set by two env vars.
  Per-project override from the admin settings panel arrives with project 2 (stored on the project,
  like `moderator_config`). Env defaults now, admin control then — consistent with the decision that
  this is ultimately controlled from the admin UI.
- **[Call]** There is no off switch. The ledger is always on.

### Tests

**Unit** (pure, no DB): IP parsing (valid v4/v6, `"unknown"`, garbage, short chain → null); route
classification; forwarded-header absent → null (no peer fallback); bucket accumulate / merge-back / cap-and-drop; event row builder (truncation,
lower-casing, `detail` allowlist rejects unknown keys).

**Integration** (real Postgres, isolated by `project_id`):

- Failed sign-in writes a `login`/`failure` row with the identifier and no account; successful
  sign-in writes `login`/`success` with the account.
- Sign-up, token refresh, password change, reset request each write their row.
- A replayed refresh token writes `token_reuse_detected`.
- Counters: several requests flush to one row with summed totals; a second flush adds, not replaces.
- A 429 and a 404 land in `rate_limited` / `not_found`.
- Secure chat (its own integration suite): requests flush to `security_activity_hourly` rows, and no
  row or column contains a conversation or group id.
- **Negatives:** a non-admin gets 403 on both read endpoints; a settings-read-only owner (the demo
  login shape) gets 403 on both; an admin of project A cannot read
  project B's rows; no response body or member-facing endpoint contains an IP or identifier.
- A ledger write failure (forced) does not fail the login.
- Hard account deletion leaves that account's ledger rows in place.
- The purge removes rows past retention and keeps the rest.

### Documentation

- `CHANGELOG.md` under `[Unreleased]`.
- `docs/SECURITY.md`: a new section stating exactly what is recorded, for how long, and who can read
  it — deployers need this to write an honest privacy notice. (Add-only: `SECURITY.md` does not
  currently state the gap.)
- `docs/MANIFEST.md`: the two endpoints, as an Agora extension.
- `.env.*.example` ×3, compose files, and wiki via `/propagate`.
- `ROADMAP.md`: move from brainstorm to in-progress when the plan lands.

## Left to the builder

- Exact column types, index definitions, and the nullable-key mechanism.
- The bucket cap size and flush interval values.
- How `token_reuse_detected` gets its request context.
- The exact `route_class` list (derive it from `routes/index.ts` and the secure-chat mounts).
- Whether the counting middleware and `meterUsage` can share plumbing without coupling product
  metering to security recording (keep them separate if in doubt).
- Table partitioning is **not** needed now; do not add it.
