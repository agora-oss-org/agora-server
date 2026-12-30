# 🔐 Security

This document covers five things:

1. **[Reporting a vulnerability](#-reporting-a-vulnerability)** — how to disclose a hole responsibly.
2. **[Deploying Agora securely](#-deploying-agora-securely)** — the operator hardening checklist (TLS,
   database encryption, secrets, network posture).
3. **[Security model](#-security-model)** and **[known limitations](#-known-limitations--hardening-roadmap)** —
   what the server enforces by design, and the honest list of what to harden next.
4. **[What Agora records about requests](#-what-agora-records-about-requests)** — the IP addresses, emails and
   activity counts it stores, for how long, and who can read them. Read it before writing a privacy notice.
5. **[Security detection and alerts](#-security-detection-and-alerts)** — what the detection rules look for, what an
   alert sends and where, and what they miss.

> Agora is **pre-1.0** software. The model below is sound, but the surface is still evolving — read the
> known-limitations section before running it on untrusted, high-stakes traffic.

---

## 📨 Reporting a vulnerability

**Please do not open a public GitHub issue for security problems.**

- **Preferred:** GitHub **Private Vulnerability Reporting** — the *Security → Report a vulnerability*
  button on this repository (creates a private advisory only maintainers can see).
- **Email fallback:** **security@recoverysky.org** (or `jenova@recoverysky.org`). PGP available on request.

Please include: affected version/commit, a description, reproduction steps or a PoC, and impact. If you
can, suggest a fix.

**What to expect:** acknowledgement within **3 business days**, an initial assessment within **7 days**,
and coordinated disclosure once a fix ships. We'll credit you in the release notes unless you'd rather
stay anonymous. We don't run a paid bounty (yet), but we're deeply grateful — this is a community
project and you're helping keep real people safe. 💜

### Supported versions
Being pre-1.0, only the **latest minor** receives security fixes. Run the most recent tagged release.

| Version | Supported |
|---|---|
| latest `0.x` minor | ✅ |
| older | ❌ — upgrade |

---

## 🛡️ Deploying Agora securely

Agora is **self-hosted**, so a meaningful share of its security is *your deployment*. The application is
written to be the trust boundary (see [Security model](#-security-model)), but it **deliberately delegates
transport security, TLS, and network isolation to your infrastructure**. This checklist is the contract.

### 1. Terminate TLS — never serve the API over plain HTTP
> **Bundled shortcut:** `docker compose --profile supabase up` (or `--profile selfhost`) brings up the API with a **Caddy** front door that does all of
> this automatically — **auto-HTTPS** (Let's Encrypt, auto-renewed), `http → https` redirect, HSTS +
> security headers, WebSocket upgrade, body-size cap, and an authoritative `X-Forwarded-For` — and it also
> serves the admin SPA + routes every service (one hop). Set `SERVER_NAME` + `RATE_LIMIT_TRUSTED_HOPS=1`.
> See `deploy/proxy/README.md`. The rest of this checklist is for bringing your own proxy/CDN instead.

Put a reverse proxy (Caddy, nginx, Traefik) or a CDN (Cloudflare) in front and terminate HTTPS there.
Agora speaks HTTP behind it; the public hop must be HTTPS.

- Redirect `http → https`.
- Send **HSTS**: `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`.
- The API does **not** set security headers itself — your proxy must add at minimum:
  `X-Content-Type-Options: nosniff`, a sensible `Content-Security-Policy`, and
  `Referrer-Policy: strict-origin-when-cross-origin`.
- socket.io (chat realtime) needs WebSocket upgrade proxied on the same origin.

### 2. Set the trusted-proxy / forwarded headers correctly
Rate limiting derives the client IP from **`X-Forwarded-For`**, read `RATE_LIMIT_TRUSTED_HOPS` hops from
the **right** (the entries trusted proxies appended), so a client-supplied left-most value can't poison
it. Your edge must set `X-Forwarded-For` to the real peer and **not trust an inbound one** — the bundled
Caddy front door does this by default (set `RATE_LIMIT_TRUSTED_HOPS=1` — Caddy is the only proxy; use `2`
if you chain a CDN/LB in front of it). The same value decides which IP the
[signal ledger](#-what-agora-records-about-requests) records, so set it identically on the API and
`@agora/secure-chat`. With a CDN/LB in front of the **bundled Caddy**, `2` is not enough on its own: Caddy must also
be told to trust that proxy, by setting `TRUSTED_PROXIES` on the `proxy` service to the range(s) it connects from
([how](../deploy/proxy/README.md#plain-http--behind-an-external-tls-terminator)). Unset, Caddy trusts nobody, the
forwarded chain has one entry, the rate limiter sees every visitor as that proxy, and the ledger IP is recorded as
empty. Only expose the API through the proxy — never bind it to a public
interface directly.

### 3. Encrypt the database — at rest and in transit
- **Managed Supabase Postgres** (the default target) is **encrypted at rest** (AES-256) by the platform,
  with automated backups. Nothing to do beyond keeping your project access controls tight.
- **In transit:** ensure `DATABASE_URL` enforces TLS — append **`?sslmode=require`** (or stricter,
  `verify-full`, with the CA) so the app↔Postgres hop is encrypted. Verify this is present; the app does
  not force it for you.
- **Self-hosted Postgres:** enable `ssl = on` with a real certificate, turn on transparent
  data-encryption / encrypted volumes (LUKS/EBS-encryption), and restrict `pg_hba.conf` to the app's
  network. Use the **transaction pooler** connection (port 6543, `prepare:false`) the app expects.

### 4. Generate strong secrets — and keep them out of the image
- **`ACCESS_TOKEN_SECRET`** signs every access JWT (HS256). Use **≥ 32 bytes** of randomness:
  `openssl rand -base64 48`. Rotating it invalidates all live access tokens (refresh still works) — a
  useful emergency lever.
- **`CRON_SECRET`**, **`MODERATION_SERVICE_SECRET`**, project **`webhook_secret`** — random,
  high-entropy, unique per deployment. These gate internal/cron routes and sign webhooks (all compared
  in constant time).
- **`SUPABASE_SERVICE_ROLE_KEY`** is god-mode over your Supabase project. Agora confines it to Auth +
  Storage only (lazy client) — keep it **server-side only**, never in any client bundle or the admin app.
  The admin/SDK use the **anon/publishable** key.
- Inject secrets via your platform's secret store or env — **never commit `.env`**, never bake secrets
  into the Docker image. The root `.env` is git-ignored; keep it that way.

### 5. Lock down CORS
`CORS_ORIGIN` **defaults to `*`**. For production set it to your exact app origin(s)
(`https://app.example.com`) — both the REST API and socket.io read it. A wildcard with credentialed
requests is a cross-origin risk.

### 6. Turn on rate limiting
Edge rate limiting is **off unless configured**. Set **`RATE_LIMIT_MAX`** (per-IP per window) and the
stricter **`RATE_LIMIT_AUTH_MAX`** for `/auth/*`, with **`RATE_LIMIT_WINDOW_SECONDS`** (default 60). Note
it is **in-memory per process** by default — see [known limitations](#-known-limitations--hardening-roadmap).
Set **`REDIS_URL`** to hold the cap in a shared **Redis** store across replicas (fail-open to in-memory if
Redis is down); either way, pair it with proxy/WAF/CDN rate limiting for real quota enforcement.

### 7. Cap request and upload sizes at the proxy
The app does not currently enforce a global body-size limit (see roadmap). The bundled Caddy edge caps it
(`MAX_BODY_SIZE`, default `25MB`); with your own proxy set `client_max_body_size` (nginx) / equivalent to
bound uploads and JSON bodies.

### 8. Operators, storage, and backups
- **`OPERATOR_USER_IDS` / `OPERATOR_EMAILS`** grant a project-wide god-view. Keep the allowlist minimal;
  prefer the **steward** role (least-privilege, DB-granted) for day-to-day moderation/conflict work.
- The Supabase Storage **`agora` bucket is public** — an **accepted design choice** (most media is
  public by nature: post images, avatars, public-space content). Paths are random
  `projectId/.../fileId` v4 UUIDs (~122 bits each), so objects **can't be enumerated/guessed** — the only
  exposure is a **leaked URL** (a forwarded link, a referrer header, a log). So: **don't upload secrets**,
  and be aware that a leaked URL to a **private** attachment (DM / private-space) is world-readable. If
  that matters for your deployment, put private uploads behind your own signed-URL/download gate.
- The **self-hosted storage backend** (`STORAGE_PROVIDER=s3` → MinIO/S3, `docs/SELF-HOSTING.md`) carries
  the **identical posture**: the api creates the bucket with an anonymous **public-read** policy and the
  same unguessable-UUID keys — same accepted trade-off, same "don't upload secrets" caveat. Serve it
  through the Caddy front door `/media` mount (never expose MinIO `:9000` publicly), and treat the MinIO root
  credentials + `POSTGRES_PASSWORD` as real secrets (strong values, `.env` out of VCS).
- Verify Supabase **automated backups** (or your own `pg_dump` schedule) and test a restore.

### 9. Keep the stack patched
Track releases (security fixes land in the latest minor), and keep Supabase, the proxy, and the base
image current.

---

### 10. Self-hosted auth (GoTrue) and social sign-in

The `selfhost` profile runs Supabase Auth (GoTrue) as its own container. Its posture, and the knobs
that keep it that way:

- **`/auth/v1/*` is public on purpose** — OAuth providers redirect to `/auth/v1/callback` and
  confirmation emails link to `/auth/v1/verify`. That is the same exposure as cloud Supabase. The
  admin surface under `/auth/v1/admin/*` is gated by GoTrue itself: it accepts only a JWT whose `role`
  is `service_role`, verified against `GOTRUE_JWT_SECRET`.
- **`SUPABASE_SERVICE_ROLE_KEY` is a root credential** for the identity store (it can mint, read and
  delete any user). It belongs on the API service only, from a secrets store — never in a client, a
  `/config.js`, or a log. The `anon` key is deliberately low-privilege and is the one supabase-js uses
  for password sign-in.
- **The `:9998` shim is internal-only.** The proxy exposes a second, unauthenticated path-stripping
  listener so the API can reach GoTrue; it must never be published to the host or a public network.
  In dev compose it *is* published (the API runs on the host there) — a dev-only concession.
- **Redirect targets are allowlisted twice.** `/oauth/callback` hands the browser a live Agora session
  in the URL fragment, so `redirectAfterAuth` is validated on `/oauth/authorize` *and* re-validated on
  the callback against `OAUTH_REDIRECT_ALLOWED_ORIGINS` (falling back to `PUBLIC_BASE_URL`; failing
  closed with `503` when neither is set). GoTrue's own `GOTRUE_URI_ALLOW_LIST` guards its hop. Keep both
  lists to exact origins you control.
- **Provider secrets rotate.** Apple's client secret is a ≤180-day JWT
  (`gen-apple-client-secret.mjs`); treat its expiry as an operational deadline. Google/GitHub secrets
  are long-lived — revoke and regenerate from the provider console if they leak.
- **GoTrue's database role is least-privilege by design** — `supabase_auth_admin` owns only the
  `auth` schema. On a non-`supabase/postgres` database use
  `apps/api/scripts/bootstrap-gotrue-role.sql` rather than reusing the application's DB role, which
  would hand GoTrue read/write on every table. See `docs/SELF-HOSTING.md`.

## 🧭 Security model

How Agora is *designed* to be secure — useful context for both operators and reviewers.

- **The server is the trust boundary.** The app connects to Postgres with a role that **bypasses RLS**;
  all authorization (ownership, space roles, operator/steward checks, moderation visibility) is enforced
  **in the request handlers**, not in the database. Treat the API as the only thing standing between a
  client and the data.
- **Chat reports reach only those who handle them.** Reporting needs access to the message; a report on a
  space's chat goes to that space's owner, active admins and moderators, and project admins, and one on a
  direct or group message to project admins. The person reported never sees the report, or a steward case
  opened from it, whatever their role, because both name the reporter; the report stores the author, so
  deleting the message changes nothing. (A steward who opens a case by hand and names a complainant is
  outside this.) A report keeps the reported words as they were at filing. `GET /reports/moderated` is the
  only route that serves them, or a chat message's content after its author deleted it
  (`apps/api/src/lib/reports.ts`), and the RLS self-read of `reports` leaves those columns out (`0071`).
- **A deleted chat message is hidden, not erased.** Standard chat only, whatever `CONTENT_DELETE_MODE` says: the
  row and its words are kept for moderation review, for as long as any other message
  (`docs/PRIVACY-POSTURE.md` §5), and its files at a new address (next point). `shapeChatMessage` blanks it for everyone, its author included; the search
  embedding and queued text go with the delete; RLS hides the row and its file rows (`0073`), and those of a
  message a moderator removed (`0074`). It can still be reported by someone who has access now and joined
  before the delete: in a space's chat their current stay counts, which leaving, a ban or a join request
  restarts; in a group, someone removed and added back still counts as having been there. The reported words
  of a space's chat are shown to its moderators and project admins; those of a direct or group message in no
  API view, only in the database. Editing a message overwrites its words, with no history, but a report filed before the edit keeps the old ones.
- **A hidden chat message's files move to an address nobody is told.** The bucket is public-read, so an address is a
  file's only lock. When a message is deleted, removed by a moderator, or goes with its chat or its space, every stored
  object of it moves to a key of 256 random bits (`apps/api/src/lib/chat-files.ts`, `0076`, `0077`). `loadMessageFiles` serves no file of
  such a message to anyone, project admins included, from the moment it is hidden; keys are never
  logged, and the store requests are left out of traces. The move runs after the delete has answered. What fails, or a
  restart cuts short, is finished by `POST /internal/cron/relocate-chat-files`, every 5 minutes in `apps/api/crontab`:
  **if you don't run the bundled `cron` service, schedule it or `apps/api/scripts/relocate-chat-files.mjs` yourself.**
  Limits: a CDN, a browser or a reader may hold a copy; a store with object versioning keeps the old version. A file
  moves whatever else its row is attached to, and is gone from there too: otherwise attaching it to a post would keep
  it in place. An upload for a chat message can't name anything else (`400 storage/one-attachment`).
  **If the API logs that files are not in storage**, they were at neither their old key nor their new one. They are not
  marked as moved and not tried again; `files.relocation_missing_at` is set, `original_path` and `relocation` keep the
  addresses. Look whether they are in a store you no longer configure, where the old address may still open. To try
  again: `update files set relocation_missing_at = null where relocation_missing_at is not null`.
  **Never run an API older than `0075` on this database again**, and don't restore a backup from before the first sweep
  without the bucket of that time: an older API opens deleted chats and hands out the new addresses, and rows from an
  old backup name addresses where nothing is.
- **Those who handle a report see the message's files through the API.** `GET /reports/moderated` lists
  them by id, type and size; `GET /reports/:id/files/:fileId` streams the original. Both ask the one rule in
  `apps/api/src/lib/reports.ts` (`readableBy`) that decides who reads the reported words: moderators of the report's space
  and project admins, never about their own message. The file must belong to the message of that very report; every
  refusal is the same `404`. The answer is `attachment`, `nosniff`, `no-store` and sandboxed by CSP, and types a browser
  could run are sent as plain bytes, because it is a stranger's upload on the API's origin.
  **No response has the address of a deleted or removed message's file.** While a message is still in the chat, the
  report's `target` has its files with the address its members already have; it stops working when the message is hidden.
  A **settings-read-only login** (`OPERATOR_RO_EMAILS`) gets none of it: the same `404`, an empty `files` list, and a
  `target` without files or their addresses. It still reads the reported words.
  Someone who opens a file and doesn't read it can't use up the storage connections that uploads and moves need: one
  person may read 3 at once (`429`), one API process 12 (`503`), both with `Retry-After`, and each read ends after
  5 minutes (`apps/api/src/lib/report-file-reads.ts`). **Who opened a file is not recorded**: the signal ledger holds
  sign-in and account events only.
- **No storage key has text from a client in it.** An upload keeps its extension only if it is on a fixed list, image
  variants are numbered, and `uploadBytes` refuses any key with other characters. In a URL a `?`, `#` or `/../` means
  something else than in a key, so on Supabase such an object was stored elsewhere than its row said. Older rows may
  have such keys; the move above works out where the object really is (`storedKey`), and touches only the row's own.
- **A deleted standard chat is closed to everyone, not erased.** `DELETE /chat/conversations/:id` (the creator of a
  direct or group chat, or a space's owner or admin) sets `conversations.deleted_at` (`0075`) and keeps every row and
  file (at a new address). Every path then answers as for a conversation that does not exist, to project admins too: the access rule
  (`apps/api/src/lib/conversation-access.ts`) and its SQL twin `space_chat_open_to` refuse it, so the routes, the
  inbox, socket joins, live events, push, search and the RLS reads all do, and a send that was under way announces
  nothing. Any new query that reads `conversations` or `chat_messages` without that rule must leave deleted ones out
  itself (`isLiveConversation()`, `inLiveConversation()`), which also covers **the chat of a deleted space**: its own
  `deleted_at` stays null, and it is closed all the same. The one exception is `lib/reports.ts`: those
  handling a report filed before the deletion still see and act on the reported message. A new report is refused, no
  route restores the chat, and its files move as above.
- **Who muted a conversation is known only to them.** The shaper leaves mute state out unless it is told the
  viewer is the row's own user (`shapeConversationMember`), so events and rosters carry none, and the RLS
  roster read leaves the columns out (`0072`).
- **Private by default (auth wall).** Every `/v7/:projectId/*` request requires an authenticated
  account. The gate is `authWall` (`packages/core/src/middleware/auth.ts`), mounted group-wide in the API and in
  `@agora/secure-chat`; it also refuses a token minted for another project, as both socket handshakes do. Its
  `AUTH_WALL_ALLOWLIST` constant is the API's entire anonymous surface (the pre-sign-in flows:
  `/auth/*`, OAuth authorize/callback, `/projects/lean`, the VAPID public key, and the dev
  JWT-signing stub). New routes are authed by default — fail closed. Adding an allowlist entry is a
  security decision requiring spec rationale; a unit test pins the list's exact contents. The RLS
  `0008` anon public-read policies were revoked (`0064`) so the DB layer states the same posture.
  Uploaded media remains fetchable by unguessable URL (see the storage section) — the one
  anonymous-readable artifact class, queued for a signed-URL follow-up.
- **`/v7/:projectId/public/*` — the second deliberate hole (internet-public entities).** Full guide:
  `docs/PUBLIC-API.md`. GET-only;
  each route independently re-derives `entity.public AND space-is-public` live (the gate itself is
  never cached) and 404s (never 403s) the moment any of that goes false — soft-delete, moderation
  removal, or the space going members-only un-exposes a post even while its `public` flag is still
  `true`. **Takedown is instant at the origin and for any reader who reloads, but bounded — not
  instant — at shared caches.** Success responses carry
  `Cache-Control: public, max-age=0, s-maxage=300, must-revalidate` plus an `ETag`
  (`lib/public-cache.ts`): `max-age=0` forces every browser to revalidate, so a reload always
  reflects a takedown, while a CDN/proxy may keep serving a stored copy for **up to 300s** after
  one. That window is the deliberate, ratified cost of making embeds cacheable; deployments needing
  a hard-instant takedown should front the surface with a cache they can purge, or drop
  `s-maxage`. Error responses are never cacheable — `no-store` is set on every error envelope
  (`app.ts`), which matters most for the gate's own 404: a cached one would keep a
  freshly-published post invisible at the edge for the whole window. Responses set `Access-Control-Allow-Origin: *` with no credentials (both a route-local
  post-`next()` override in `routes/public.ts` for normal responses, and, since hono's app-wide
  `cors()` short-circuits `OPTIONS` before routing, a matching case in the app-level `cors()`
  origin callback for the preflight itself — see `app.ts`) so third-party origins can embed the
  content; the rest of the API keeps the configured `CORS_ORIGIN`. `?include=user` redacts PII
  before it reaches the anonymous internet: `birthdate` and the free-form profile `metadata` jsonb
  are always nulled/emptied on this surface (username/name/avatar/bio still ride along). The
  shared `/v7/*` rate limiter (`lib/rate-limit.ts`) covers this prefix too, but only when
  `RATE_LIMIT_MAX` is configured — unset, anonymous internet-public reads are unlimited like every
  other `/v7/*` route. Spec:
  `docs/superpowers/specs/2026-07-18-internet-public-entities-design.md`.
- **Row-Level Security is defense-in-depth.** Every table has RLS enabled with a **deny-all backstop**.
  The `0008` anon public-read policies were revoked (migration `0064`, alongside the auth wall) and
  `anon`'s `SELECT` grants pulled with them — `anon` now has no read access at all. The only remaining
  read policies are **authenticated self-access** reads (a signed-in user sees only their own private
  rows, via `SECURITY DEFINER` helpers in a non-exposed `private` schema). **There are no client write
  policies — all writes are server-only** — and `profiles` is intentionally not exposed (RLS can't mask
  the `email` / `secure_metadata` columns). So even if an anon/authed key ever reached the DB directly,
  the blast radius is bounded (anon gets nothing; an authed key gets only its own rows).
- **Multi-tenant isolation by `project_id`.** `:projectId` is validated (UUID + existence) in middleware
  and every query is scoped to it; tenants can't read across each other.
- **DB resolution fails closed.** The per-project DB resolver seam (`@agora/core/db`) propagates resolver
  errors — there is no "resolver failed → shared database" fallback, so a misconfigured multi-DB
  deployment can never silently serve one project's request from another's database. Single-`DATABASE_URL`
  deployments are unaffected (no resolver is ever registered; every request uses the one shared handle).
- **Authentication.** Identity is backed by **Supabase Auth** (passwords never touch Agora code — they go
  straight to Supabase; never logged or stored). Agora mints its own **HS256 access JWTs** (short-lived,
  ~30 min) plus **rotating refresh tokens** with **reuse-detection** (a replayed token revokes the whole
  family), a 30-second grace window for racing tabs, SHA-256-hashed storage, and a cron that purges
  expired tokens. External identity (`verify-external-user`) uses **RS256 with per-project public keys**
  and pinned audience + issuer. **Native-auth email links fail closed:** the confirm/reset/resend paths
  require **`AUTH_EMAIL_LINK_ALLOWED_ORIGINS`** (there's no way to validate a client-supplied
  `emailRedirectTo` without it) — unset, they return **`503 auth/email-not-configured`** rather than email
  a link built from an unvalidated origin; a supplied `emailRedirectTo` is checked against that allowlist
  (**open-redirect guard**, else **`400 auth/email-redirect-not-allowed`**). Supabase-backed auth brokers
  its own emails and is unaffected.
- **Authorization tiers.** A hierarchy `operator ⊇ owner ⊇ admin ⊇ steward ⊇ member`. The deployment
  **platform-operator** (env allowlist, cross-tenant) plus DB-granted **per-project** `owner`/`admin`/`steward`
  (`project_roles`) are stamped into the JWT (`operator`/`powner`/`padmin`/`steward` claims) and read back
  per request — no extra DB hit. Within-project powers (moderation, reports, suspensions, project config,
  private-space access) accept owner/admin; **deployment** powers (running config, DB size, server
  resources) stay operator-only. Role grants take effect on the user's next token
  refresh (see the revocation-latency limitation below).
- **Settings-read-only principals** (`OPERATOR_RO_EMAILS`): a shared demo/operator login can hold
  the full operator view yet is server-blocked (`assertSettingsWritable`, after the project-admin gate)
  from saving settings (feed, moderator, steward, social, webhooks, per-space read receipts) and from
  granting or revoking project roles and stewards (`403 settings/read-only`), and from reading the signal
  ledger (`403 security/ledger-denied`), and from the files of reported chat messages (`404`, see above), though not
  from the reported words. Its other admin powers, such as moderation and suspensions, are
  unaffected. Per-identity and server-enforced —
  independent of, and stricter than, the client-side `VITE_SETTINGS_READ_ONLY` display flag. Additive;
  no existing gate is relaxed.
- **Internal endpoints & webhooks** (cron, moderation apply, webhook signatures) are gated by secrets
  compared in **constant time** (`crypto.timingSafeEqual`); webhooks are **HMAC-SHA256 signed** with a
  timestamp, in both directions.
- **Injection-resistant data access.** All SQL goes through Drizzle's parameterized `sql` template —
  including the raw RPC/search/rollup queries; no user input is concatenated into SQL. Email-enumeration is
  avoided on auth flows (uniform 200s), and the link-preview fetch is **SSRF-guarded** (scheme allowlist,
  private-IP/loopback/metadata blocking, timeout, response-size cap), as are
  [security alerts](#-security-detection-and-alerts); both have
  [known gaps](#-known-limitations--hardening-roadmap).
- **Secrets don't leak.** The operator config endpoint reports secrets as booleans and strips credentials
  from `DATABASE_URL`; request logging records method/path/status/duration only — no bodies, tokens, or
  headers. IP addresses and user agents are not in those log lines, but they are stored in the database and,
  when OpenTelemetry tracing is on, exported with every request's trace — see the next section.

---

## 🧾 What Agora records about requests

Agora keeps a **signal ledger**: two Postgres tables that let a community investigate abuse after the
fact. It records IP addresses, user agents and attempted sign-in emails. It is **always on; there is no
off switch**. [Detection rules](#-security-detection-and-alerts) read it and store what they find as flags, which hold IP
addresses and emails too. If you run Agora, **your privacy notice should reflect both sections.**

### What is stored

**`security_events` — one row per sign-in or account event:**

| Stored | Detail |
|---|---|
| Time, event, outcome | `signup`, `signup_rejected`, `login`, `logout`, `oauth_login`, `external_login`, `token_refresh`, `token_reuse_detected`, `password_change`, `password_reset_request`, `password_reset_complete`, `email_verify`, `verification_email_request`, `account_deletion_request`, `account_deletion_complete`; each a success or a failure |
| Account id | Stored on successful sign-ins, token refreshes and replays, password changes, account-deletion events, sign-ups that need no email confirmation, and sign-outs (from the access token or, without a valid one, from the refresh token that was revoked). On a completed password reset, stored only when the account already has a profile in the project, i.e. has signed in before. Empty on a sign-out sent with another project's access token, unless it also revoked a session here. Empty on everything else, including `email_verify`, which stores neither account nor email |
| IP address | Empty when no valid address was forwarded |
| User agent | As sent by the client, cut to 512 characters |
| Attempted email | Lower-cased. Stored on email sign-ups (accepted and rejected), failed sign-ins, password-reset requests and verification-email requests, whether or not an account exists |
| Small fixed details | Reason for a rejected sign-up or failed sign-in, sign-in method, whether a sign-up needs confirmation, OAuth provider, whether an OAuth or external sign-in created the account, whether an OAuth callback was a sign-in or a link, verification type, deletion mode, whether a reused refresh token had been rotated or revoked. Each event has a fixed list of allowed fields; anything else is discarded |
| Service, device id | The service is always `api` today; the device id column is reserved and always empty |

**`security_activity_hourly` — request totals, not individual requests.** One row per hour, account (empty
if not signed in, or signed in to another project), IP address, broad area (`entities`, `chat`, `search`, `secure-chat`, …) and read/write,
holding how many requests were made and how many were denied (401/403), not found (404), rate-limited (429)
or failed (5xx). It does not hold URLs or which post, person or conversation was requested. Both the API and
`@agora/secure-chat` feed it; CORS preflight requests are not counted.

**Never written to either table:** passwords, tokens, reset codes, request bodies, message content or
ciphertext, conversation or group ids.

### How long it is kept

| Table | Setting | Default |
|---|---|---|
| `security_events` | `SECURITY_EVENT_RETENTION_DAYS` | 180 days |
| `security_activity_hourly` | `SECURITY_ACTIVITY_RETENTION_DAYS` | 90 days |
| `security_flags` (what the detection rules raised; holds IPs and emails) | `SECURITY_EVENT_RETENTION_DAYS`, counted from when the flag was last seen, whatever its status | 180 days |
| `security_alert_deliveries` (when an alert was sent, no IPs or emails) | `SECURITY_EVENT_RETENTION_DAYS`, counted from its creation | 180 days |

A flag's evidence can outlive the hourly counts it was drawn from.

**Nothing expires unless the purge runs.** `POST /internal/cron/purge-security-ledger` deletes older rows.
The bundled `cron` service calls it daily at 03:30 UTC and needs `CRON_SECRET` set; without that service,
schedule the endpoint or `apps/api/scripts/purge-security-ledger.mjs` yourself.

**Deleting an account does not delete its ledger rows.** They stay until retention removes them, so a banned
person can't erase the evidence by deleting the account. Deleting the project deletes its rows. Database
backups keep their own copies.

### Who can read it

- **Project owners and admins, and platform operators**, for one project at a time, through
  `GET /v7/:projectId/admin/security/events` and `…/activity`, and `…/flags` for detection flags ([MANIFEST](MANIFEST.md),
  *admin/security*). The admin app shows all three in its **Security** tab.
- **Never settings-read-only logins** (`OPERATOR_RO_EMAILS`), even when they own the project
  (`403 security/ledger-denied`).
- ⚠️ **Anyone who can open an exposed demo with its default login.** The `demo` compose profile pre-fills its
  sign-in form from `AGORA_DEMO_EMAIL` / `AGORA_DEMO_PASSWORD`, which default to the seeded
  `agora-admin@agora-oss.org` and its published password. `.env.selfhost.example` lists that account in
  `OPERATOR_EMAILS` and not in `OPERATOR_RO_EMAILS`: it is a **full operator and can read this ledger**. Never
  expose the demo profile publicly with that default. Change that account's password and point the demo at a
  settings-read-only account ([how](SELF-HOSTING.md#try-the-demo-app-the-demo-profile)).
- **No member-facing API returns ledger data**, not even to the person it describes.
- **Whoever receives a project's security alerts** sees the IP addresses, emails and account ids in them, without passing any check
  here ([alerts](#alerts-send-personal-data-out)). None are sent until a project owner sets an address.
- Anyone with direct access to the database or its backups can also read it.

### How far to trust the IP addresses

A recorded IP is only as trustworthy as the proxy that sets `X-Forwarded-For`
([§2](#2-set-the-trusted-proxy--forwarded-headers-correctly)).

- `RATE_LIMIT_TRUSTED_HOPS` must match the number of proxies in front of **both** the API and secure-chat.
  Too low records a proxy's address for everyone.
- If `X-Forwarded-For` is missing, has fewer entries than that, or the chosen entry isn't a valid IP address,
  the IP is stored as **empty**. The ledger never uses `X-Real-IP`, which a client can forge, and never guesses
  from the network connection. (The rate limiter does still fall back to `X-Real-IP`.)
- **A CDN or load balancer in front of the bundled Caddy** needs `TRUSTED_PROXIES` set on the proxy as well as
  the right `RATE_LIMIT_TRUSTED_HOPS`, or every IP is recorded as empty
  ([§2](#2-set-the-trusted-proxy--forwarded-headers-correctly)).

### Known limits

- **Realtime is not recorded.** socket.io and `/secure-socket/` connections and events leave no trace here.
- **Most failed attempts have no event row.** Only sign-ups rejected by the validation webhook, failed
  sign-ins and replayed refresh tokens are recorded as failures. A sign-up refused by the auth provider, a
  wrong current password, an invalid reset or verification link, a failed OAuth callback or an invalid
  external token only adds to the request counts.
- **A successful `signup` row does not prove an account was created.** With native auth, signing up with an
  already-registered email gets the same "confirmation required" reply as a new one, so as not to reveal
  that the account exists, and is recorded the same way.
- **First-time OAuth and external sign-ins have no `signup` row.** They are recorded as `oauth_login` /
  `external_login` with `newAccount: true` in the details, and without the email. To count new accounts, look
  at those as well as `signup`.
- **Linking an OAuth provider to an account is also recorded as `oauth_login`**, told apart by `flow: "link"`
  in the details (a sign-in has `flow: "signin"`). The provider stored is the one Supabase confirmed, or empty.
- **People who are not signed in can still add event rows**, through sign-ups, failed sign-ins, password-reset
  requests and verification-email requests. Set `RATE_LIMIT_AUTH_MAX` to cap this: rate limiting is off unless
  set. A sign-out with no valid access token adds a row only if it ended a session.
- **Requests stopped by the edge rate limiter have an IP but no account**: they are refused before sign-in
  is checked. After a restart they are not counted for a project until that process has served another
  request for it.
- **The connection routes outside a project path are only partly counted.** `/v7/connections…` and
  `/v7/users/:userId/connection…` have no project in the URL, so a request there is counted only when its
  sign-in is accepted. Requests with a missing or invalid token, from a suspended account, or stopped by the
  edge rate limiter are never counted on those routes. On project-scoped routes, a suspended account's
  refused requests are counted against that account.
- **Counts can be incomplete.** They are held in memory and written about every 10 seconds. A crash or restart,
  including a normal deploy, loses whatever has not been written yet: normally up to about 10 seconds, but more
  if the database has been unreachable, because unwritten counts stay in memory until a write succeeds. At 50,000 distinct combinations between
  writes, new ones are dropped and logged; the API also counts them in `agora_security_activity_dropped_total`.
- **Events can be missing.** A failed ledger write is logged and never fails the request.
- **Tracing keeps a second copy, outside the ledger's retention.** Compose and the env templates leave it off
  (`OTEL_SDK_DISABLED=true`). When it is on, the trace of **every** HTTP request to the API and secure-chat
  carries the client IP (the left-most `X-Forwarded-For` entry), the user agent and the full URL: the ids in
  the path, secure-chat conversation ids included, and query values such as `?ip=`, `?identifier=` and `?subjectValue=` on
  the read API. Traces follow the trace store's own retention (48 hours in the bundled Tempo config); the
  retention settings and purge above do not touch them. In the bundled observability stack Grafana is reachable
  through the front door at `/grafana/` — with no login and admin rights in `docker-compose.yml`, behind a login
  whose default password you must change in `docker-compose.prod.yml` — so with tracing on, whoever can open it
  can see client IPs and searched filter values. Proxy access logs, if you enable them, are likewise
  separate.
- **The purge covers the shared database only.** External per-project databases registered through the DB
  resolver are not purged, of ledger rows, flags or alert records.

### Upgrading: audit role grants made by a shared read-only login

Up to version 0.23.0, a settings-read-only login that owned a project (such as the seeded public demo login)
could grant roles, including `admin`, to other accounts. That is now blocked, but **earlier grants are
not removed**, and an admin granted that way can read the ledger. If you ever shared such a login, look in
`project_roles` for rows whose `granted_by_id` is that account, then for grants made by those grantees, and
revoke what you don't recognise. `granted_by_id` becomes empty when the granting account is deleted, so
review rows with no grantor too.

---

## 🚨 Security detection and alerts

Every 2 minutes a scheduled checker runs ten rules over the signal ledger, separately for each project. A rule that
matches raises a **flag**, shown in the admin app's **Security** tab. New high and medium flags are also sent to an
alert address, if the project has set one.

**A flag is evidence, not a verdict. Nothing acts on one:** no account, address or request is blocked, slowed or
suspended because of it. A person has to look and decide.

### What is detected

These are the defaults. A project owner can switch each rule off and change its numbers and severity in **Settings →
Security**.

| Rule | Raises a flag when | About | Severity |
|---|---|---|---|
| `signup_flood_ip` | one address makes 5 or more sign-up attempts in 60 minutes. New accounts from OAuth and external sign-ins count too, unless a setting leaves out the external ones (see below) | address | high |
| `signup_flood_domain` | 20 or more email sign-up attempts in 60 minutes use the same email domain. Large public mail providers are ignored, and a project can add more | email domain | high |
| `login_guessing_source` | one address fails to sign in to 10 or more different emails in 60 minutes | address | high |
| `login_guessing_target` | one email has 10 or more failed sign-ins from 3 or more networks in 60 minutes | email | medium |
| `login_guessing_pair` | one address fails 20 or more times on the same email in 60 minutes | address | medium |
| `token_replay` | a refresh token that was already exchanged is used again after the grace period (`REFRESH_TOKEN_GRACE_SECONDS`, 30 by default) | account | high |
| `scraper_reads` | an account, or an address that isn't signed in, makes 2,000 or more reads in one clock hour and writes are under 1% of the total. Requests refused with 401, 403 or 429 are left out; not-found and failed ones count. Searches count as reads | account or address | medium |
| `dormant_burst` | an account older than 30 days that was silent for 30 days makes 200 or more requests in one clock hour. The day before the burst is not looked at, so a slow start doesn't hide it | account | low |
| `takeover_hint` | an account is signed in to from a network the ledger has no earlier record of for it, and its password is changed within 60 minutes | account | high |
| `reset_new_network` | a password reset is completed from a network the ledger has no earlier record of for the account | account | medium |

- **IPv6 addresses are treated as their /64 network**, both in what a flag names and in deciding whether a network
  is new. An IPv4 address is judged by itself.
- **Turn off counting external sign-ins if your own backend signs everyone in** through
  `/auth/verify-external-user`. All its requests come from one address, so its new members look like a sign-up flood
  and raise a false high alert.
- **Private, loopback, link-local and carrier-shared (`100.64.0.0/10`) addresses are never what a flag is about.**
  They mean the proxy settings are wrong; the Security tab warns about that instead.
- **Staff are left out of `scraper_reads` and `dormant_burst` only**: accounts holding a project role, and
  operators. The other rules cover them, because a compromised admin matters most. Settings-read-only logins never
  count as staff.

### What a flag holds, and who can read it

A flag names an IP address, an IPv6 network, an account, an email or an email domain. It also holds the counts and
times that triggered it, up to 20 sample emails, addresses or account ids of each kind, and any note an admin adds.
It never holds user agents, tokens or passwords.

Flags follow the ledger's rule, [who can read it](#who-can-read-it): project owners and admins and platform
operators, never settings-read-only logins, never a member-facing response. The detection settings can be read by
the same people and changed only by a project owner or an operator. Retention is in [the table
above](#how-long-it-is-kept).

A flag stays open while its rule keeps matching and expires after 24 hours without a match. **Dismissing one
silences that rule for that subject for 24 hours**; after that a match raises a new flag.

**Changing a rule also affects its open flags.** Raising its severity raises an open flag the next time it matches,
which can send another alert. Lowering it changes new flags only. Switching a rule off does not close its flags:
they stay open until they expire, up to 24 hours after their last match.

### Alerts send personal data out

The alert address is **the one way ledger data leaves Agora without passing the check above.** Nothing is sent until
a project owner sets an address.

- **An alert contains** the rule, its severity, the number of flags and, for up to 20 of them, the subject (IP
  address or network, email, email domain or account id), its count and when it was first and last seen. The generic
  format adds the project's id and the flags' ids. Evidence samples and notes are not sent.
- **Slack and a public ntfy server are third parties.** With either as the target you are giving them your members'
  IP addresses and emails. Say so in your privacy notice, or use your own endpoint or ntfy server.
- **The generic format is signed** (HMAC-SHA256 with a secret you choose, the same scheme as the project webhook).
  Slack messages are not: whoever has a Slack webhook address can post to it.
- **The address, secret and token are write-only.** No API returns them, only whether they are set and the address's
  host. They are stored unencrypted in the database, like the project webhook secret. Pointing the address at
  another origin (scheme, host or port) drops the stored secret and token unless they are sent again.

**Where alerts may go.** Only `http` and `https` addresses on public hosts. The host is resolved and checked when
the address is saved and again before every send. Redirects are not followed, a request is given up after 5 seconds,
and the answer is discarded. The request is left out of traces, because a Slack address is itself a credential. The
host name alone can still appear there, from the DNS lookup.

**That check has gaps.** The name is looked up once for the check and again by the request itself, so a host whose
DNS answer changes in between can still lead to a private address. Two kinds of IPv6 address that carry an IPv4 one
are not recognised as private: local-use NAT64 (`64:ff9b:1::/48`) and SIIT (`::ffff:0:a.b.c.d`). They matter only on
a network that translates them. **On a shared deployment a project owner chooses the host name**, not you: if you
don't trust them all, also block the API's outgoing connections to your internal network.

`SECURITY_ALERT_ALLOW_PRIVATE_TARGETS=true` also allows private addresses, for example an ntfy server on your own
network. It applies to **every project on the deployment**: any project owner can then make the server send requests
into your internal network and learn from a test alert whether something answers there. Leave it off if you don't
trust every project owner that far.

### Known limits of detection

- **It only informs.** Blocking, throttling and suspending are up to you.
- **It needs the schedule.** The bundled `cron` service calls `POST /internal/cron/security-detect` and needs
  `CRON_SECRET`; otherwise schedule that endpoint yourself (send the header `X-Cron-Secret: <your CRON_SECRET>`), or
  `apps/api/scripts/security-detect.mjs` (it needs a source checkout, as the published image has no `tsx`). While it
  isn't running there are no new flags and no alerts. The Security tab says so once the last run is more than 10
  minutes old, but **nobody is alerted about it**.
- **An outage is not caught up.** Rules look at the last 60 minutes (a setting per rule), and `scraper_reads` and
  `dormant_burst` at the current and previous clock hour. An attack that ended more than about an hour or two before
  detection resumes is never flagged, though its ledger rows exist. After an outage, search the ledger for the gap.
- **A slow or failing rule raises nothing in that run.** A query that takes over 10 seconds is stopped. The Security
  tab names the rules that failed in the last run, but nobody is alerted.
- **Nobody is told until an alert address is set.** Flags appear in the admin app only. There are no push or email
  alerts.
- **An alert is lost if its target is down for about 10 minutes.** It is tried 5 times, once per run, then given up.
  Its flags count as alerted and are not sent again unless their severity rises. They stay in the Security tab. It
  shows only the project's newest alert, so a later one that gets through, for any rule, hides the lost one.
- **Alerts are grouped.** Each rule sends at most one per run and then waits 30 minutes (a setting) before the next,
  which counts the flags raised in between. A flag that merely grows is not reported again. Low severity never
  alerts. The same alert can arrive twice if the server stops right after sending it.
- **`takeover_hint` and `reset_new_network` stay silent if the account has any earlier record from the attacker's
  network**, a session renewal included, and if the account has no earlier record with a public address. They also
  match a real member who changes or resets a password while travelling.
- **A new network means one that is not in the ledger.** While the ledger is young, or once older records have
  expired, a member's usual second network looks new. If they change their password after signing in there,
  `takeover_hint` raises a high alert.
- **`dormant_burst` needs history.** Until the ledger covers its 30 days plus one, the Security tab lists it as "not
  enough history recorded yet". It can never run if `SECURITY_ACTIVITY_RETENTION_DAYS` is shorter than that. At
  exactly that length it can switch off for an hour or two after each purge.
- **Wrong proxy settings blind most rules, the account-takeover ones included.** If requests are recorded without an
  address, or all with your proxy's private one, these stop working: `signup_flood_ip`, `login_guessing_source`,
  `login_guessing_target`, `login_guessing_pair`, `takeover_hint`, `reset_new_network`, and `scraper_reads` for
  visitors who aren't signed in. They can't judge such requests, so they stay silent rather than raise false flags: to
  `takeover_hint` and `reset_new_network` a private address is never a new network, nor a history to compare with.
  `login_guessing_target` is the one exception: it still counts those failed sign-ins, but sees them all as coming
  from one address or none, so it seldom reaches its "several addresses" threshold.
  These keep working: `signup_flood_domain`, `token_replay`, `dormant_burst`, and `scraper_reads` for signed-in
  accounts. The Security tab warns when any events of the last 24 hours have no address or a private one.
- **Rules see only what the ledger records**, with [its gaps](#known-limits): nothing about sockets, most refused
  sign-ups or lost counts. Events recorded before `token_reuse_detected` had a reason are ignored by `token_replay`.
- **A repeated token replay may count once.** The first one ends that session's tokens, and later uses are recorded
  as `revoked`, which the rule ignores. `token_replay` can also fire for a harmless client that retries late.
- **Someone who spreads out is not caught**: many addresses, each under the limits, with many email domains.
- **`signup_flood_domain` sees email sign-ups only.** OAuth and external sign-ins record no email.
- **The limits are fixed numbers**, not learned from your traffic. A site that renders pages on its own server
  reaches the API from one address and can trip `scraper_reads`; so can many people behind one shared address, for
  any rule that goes by address. Raise the number, switch the rule off or dismiss the flag.
- **An IPv6 flag names a /64**, which can be a household or a whole site.
- **One rule flags at most 200 subjects per run.** The Security tab says when a rule reached that.
- **The admin app's ledger links put an IP address or email in the page's URL**, so it stays in the browser's
  history and in proxy access logs, if you keep them. If you use Umami, the admin app asks it to leave query strings
  out (`data-exclude-search`); this has not been checked against a running Umami, so look at your own.

---

## 🚧 Known limitations & hardening roadmap

Honest disclosure of where the implementation is thinner than the model, roughly by priority. These are
the areas we're actively looking into; contributions welcome.

| Area | Status / risk | Direction |
|---|---|---|
| **Secure Chat crypto is unaudited** | ⚠️ **Known gap — the most consequential one here.** Secure Chat implements MLS (RFC 9420) via [`ts-mls`](https://github.com/LukaJCB/ts-mls) (pinned `1.6.2`). **Neither `ts-mls` nor Agora's integration around it has had an independent security audit.** `ts-mls`'s own README states it "has not undergone a formal security audit"; it is single-maintainer. Agora's layer on top (session management, persistence, key-package handling, history restore) is likewise unreviewed. The blind-relay architecture is sound *by design* — the server stores only ciphertext and holds no keys — but **design intent is not the same as verified implementation**, and a client-side protocol flaw would not be visible from the server side at all. **Do not rely on Secure Chat where compromise would put someone at risk.** | Independent cryptographic review is explicitly welcome and is a reason this code is public. All MLS sits behind the small `SecureChatCrypto` interface, so the concrete core is a **deferred, reversible choice** — [OpenMLS](https://github.com/openmls/openmls) (Rust/WASM, independently audited by SRLabs, March 2026) is the intended upgrade path if/when the binding work is justified; the server contract does not change either way. |
| **Link-preview and alert SSRF (redirects + encodings)** | ✅ **Fixed.** `/utils/get-metadata` now validates the host on the initial URL **and every redirect hop** (manual redirect following via `lib/ssrf.ts`), resolves the host and rejects any private resolved IP, and covers IPv6 (incl. IPv4-mapped) + numeric-IP encodings (decimal/octal/hex). Security alerts use the same host checks and follow no redirects. | **Residual, for both:** a narrow DNS-rebinding TOCTOU between our resolve and `fetch`'s own resolution; and IPv6 local-use NAT64 (`64:ff9b:1::/48`) and SIIT (`::ffff:0:a.b.c.d`) addresses are not recognised as private. For alerts, a project owner chooses the host name. Close the rebinding gap later by pinning the connection to the validated IP (a custom dispatcher/`lookup`). |
| **User-suspension enforcement** | ✅ **Fixed.** `requireAuth` now rejects an actively-suspended user (`403 auth/suspended`) on every authed request (and every secure-chat socket handshake), and suspending revokes the user's refresh families so the session can't be renewed. Operators bypass (they lift). Operator suspend/lift endpoints added (`/users/:id/suspend`). **Now backed by a fail-closed Redis index** — see the row below. | **Follow-up:** an admin-app UI to view/manage suspensions. |
| **Suspension index — fail-closed** | ✅ **Hardened.** When `REDIS_URL` is set, the per-request/per-handshake suspension check (`hasActiveSuspension`) reads a Redis SET `suspended:profiles` (O(1), no DB hit), kept correct by **hydrate-on-boot** (atomic rebuild) + **write-through** `SADD`/`SREM` on suspend/lift + a **reconcile cron** (`POST /internal/cron/sync-suspensions`, every 5 min). It **fails closed**: a *configured-but-unreachable* Redis returns **`403`/`503`** (the request is denied — there is **no DB fallback** for a down-but-configured Redis, which would fail open). The DB-read path is used **only when Redis is not configured** (single-replica API + the hermetic test suite). The standalone **`@agora/secure-chat`** service treats Redis as a hard dependency and gates readiness on a **`/health`** check that returns `503` until the index hydrates — so an *empty* set can't fail open before boot. | — |
| **Rate-limit durability + IP spoofing** | ✅ **Fixed.** The client IP is now read `RATE_LIMIT_TRUSTED_HOPS` hops from the **right** of `X-Forwarded-For` (was the spoofable left-most), and an **optional Redis store** (`REDIS_URL`, least-privilege ACL) holds the cap across replicas — fail-open to in-memory. Still off unless `RATE_LIMIT_MAX` is set. | Pair with proxy/WAF limits at very high scale; `cf-connecting-ip` support if Cloudflare-fronted. |
| **Upload size / image bounds** | ✅ **Fixed.** App-layer cap `MAX_UPLOAD_BYTES` (default 25 MiB, `413`) on every upload path + a 50 MP image limit (`sharp limitInputPixels` + a metadata pre-check), in addition to the proxy's body cap. | — |
| **Public storage bucket** | ✅ **Accepted (documented).** The `agora` bucket is public by design (most media is public); paths are unguessable v4-UUIDs so there's no enumeration — only leaked-URL exposure. Signing every URL would tax all media reads + break caching to protect mostly-public content (poor trade). | Residual: a leaked URL to a private attachment is world-readable — don't upload secrets; gate private uploads yourself if needed (see deploy checklist §8). |
| **`ACCESS_TOKEN_SECRET` strength** | ✅ **Fixed.** Env validation now requires `min(32)` (was `min(1)`); `openssl rand -base64 48` documented above. | — |
| **JWT verify algorithm pinning** | ✅ **Fixed.** `algorithms: ["HS256"]` pinned on the access-token + socket.io verifies (and the `services/scorer` write-back); the external-auth verify pins `["RS256"]`. | — |
| **Security headers** | ✅ **Addressed at the edge.** The bundled Caddy proxy sends HSTS + `X-Content-Type-Options` + `Referrer-Policy` + `X-Frame-Options` (and strips `Server`). The API itself still sets none. | Bring-your-own proxy must add them; a strict app-specific CSP is the remaining tuning (commented starting point in the Caddyfile). |
| **Role/privilege revocation latency** | ⚠️ **Known gap.** Authorization tiers (operator/owner/admin/steward) are stamped into the short-lived access JWT and read per request with **no DB hit** (by design — fast, stateless). Revoking a role deletes the grant and drops it on the user's next token **refresh**, but an **already-minted access token keeps its elevated claims until it expires — up to ~30 min** (`ACCESS_TOKEN` TTL). So a **revoked admin/owner retains access for that window**; for `owner` it also includes suspension-immunity. The cross-replica role cache adds ≤30s on top (it's in-process, not the shared Redis — which today serves only rate limiting). This is the same tradeoff already accepted for the `operator`/`steward` flags, but more consequential for admin/owner. **No store is consulted on the request hot path**, so neither the cache nor Redis is the dominant factor — the live JWT is. | Make revoke bite immediately: **(a)** `revokeAllForProfile()` on owner/admin revoke (kills refresh-extension; cheap, no infra, ~90% of the value), and/or **(b)** a per-request token-version / `roles_epoch` check (true immediate revocation — the one place a shared fast store like Redis would earn its keep on the auth path). Interim mitigation: shorten `ACCESS_TOKEN` TTL. Tracked for the managed-hosting **isolation-hardening** pass (sub-project G). |
| **CORS default** | Defaults to `*` if unset. | Documented; consider failing/​warning loudly on a wildcard in production mode. |
| **RLS write policies** | None by design (writes are server-only). Safe today, but means RLS offers no second line for writes if the app boundary is bypassed. | Tracked as a deliberate trade-off; revisit if direct-DB access patterns are ever introduced. |

---

*Security is a practice, not a checkbox. If something here is wrong, unclear, or out of date, please tell
us — privately for anything exploitable.*
