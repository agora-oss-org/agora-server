# @agora/api

> The Agora backend — a Replyke-API-compatible community/social server.

Hono on Node 22, one router per domain under `/v7/:projectId/*`, talking to Supabase Postgres
through Drizzle. This is the **reference package**: the contract's server side, and where every
endpoint, permission check, and piece of business logic lives.

For the project overview, see the [root README](../../README.md). For the exact wire contract, see
[`docs/MANIFEST.md`](../../docs/MANIFEST.md) (endpoints + socket.io events) and
[`docs/MODELS.md`](../../docs/MODELS.md) (response shapes).

## Stack

- **API** — [Hono](https://hono.dev) on Node 22, one router per domain under `/v7/:projectId/*`
- **Data** — **Drizzle ORM** over a direct `postgres.js` connection to the Supabase transaction
  pooler (`:6543`, `prepare:false`). Drizzle owns *all* DB access; the schema in
  `src/db/schema/*.ts` is the single source of truth.
- **Auth** — Supabase Auth backs password identity + confirmation/reset emails; Agora mints its own
  access (30 m) + refresh (30 d) tokens with **rotation + reuse-detection + 30 s grace**. External
  users authenticate via RS256 JWT (verified against a per-project public key). OAuth providers are
  brokered through Supabase (PKCE).
- **Realtime** — **socket.io** for chat; REST writes fan out durable events to conversation rooms,
  byte-compatible with the SDK's socket contract.
- **Search** — **Voyage AI** (`voyage-3.5`) embeddings + pgvector for semantic content search;
  **Anthropic** powers `/search/ask` RAG Q&A (streamed over SSE).
- **Storage** — Supabase Storage; images get `sharp`-generated webp variants.
- **Webhooks** — Replyke-style project webhooks (blocking validation + fire-and-forget broadcast,
  HMAC-signed) plus per-space content digests.
- **Supabase JS client** — reserved for Auth + Storage *only*; everything else is Drizzle.

## Architecture

```
client + forked Replyke SDK
   │  HTTPS  /v7/:projectId/<domain>/...        (+ socket.io for chat realtime)
   ▼
@agora/api  (Hono)   endpoints · business logic · permission checks
   │  Drizzle ORM (postgres.js, Supabase transaction pooler :6543, prepare:false)   ← owner role, bypasses RLS
   ▼
Supabase Postgres   schema · triggers · RPC · pgvector · PostGIS · RLS
        ├── Supabase Auth     (passwords, confirmation/reset emails, OAuth)
        └── Supabase Storage  (file/image bytes)
        Voyage AI ──▶ embeddings        Anthropic ──▶ /search/ask answers
```

**The server is the trust boundary.** It connects as the table-owner role (so RLS never constrains
it) and enforces every ownership / role check in the handlers. RLS is enabled as defense-in-depth
with public-read policies — a client *could* read public content directly with the publishable key —
but in normal operation everything flows through the Agora API.

## Layout

```
apps/api/
├── drizzle/     # generated + hand-written SQL migrations (0000–0019)
├── scripts/     # seed.sql, send-digests.mjs, recompute-scores.mjs, *-e2e.mjs
├── test/        # vitest integration suites (real cloud Postgres)
└── src/
    ├── index.ts     # entrypoint: serves the app + attaches socket.io
    ├── app.ts       # createApp() — side-effect-free Hono app (drives in-process tests)
    ├── db/          # Drizzle client + schema/*.ts (source of truth)
    ├── lib/         # env, supabase, tokens, embeddings, llm, storage, shape, validation, webhooks,
    │                #   digests, ranking, feed-config, recompute, rerank, space-access,
    │                #   moderation-config, moderation-visibility
    ├── http/        # error + pagination envelopes, context types
    ├── middleware/  # project resolution, JWT auth
    ├── routes/      # one router per domain
    └── realtime/    # socket.io server, typed to the SDK's event contract
```

`src/routes/entities.ts` is the reference for a fully-built domain router.

## Getting started

From the **repo root** (the api depends on the built `@agora-server/contract` package):

```bash
corepack enable          # activate the pinned pnpm
pnpm install             # install all workspaces
pnpm -r build            # build every package (contract first, topologically)
```

Then, from `apps/api`:

```bash
cp ../../.env.dev.example .env  # or .env.selfhost.example — see the root README → Environment files
pnpm db:migrate           # apply migrations to your Supabase DB (idempotent; safe to re-run)
pnpm dev                  # http://localhost:4000/v7   (GET /health to verify)

# 1. tenant/project rows + trigger/RPC validation (asserts loudly on failure)
url=$(grep '^DATABASE_URL=' .env | cut -d= -f2-); psql "$url" -v ON_ERROR_STOP=1 -f scripts/seeds/seed.sql

# 2. the admin login + demo content (needs the server running + the project row above)
pnpm seed                 # prompts: admin email/password, then "seed demo content? [Y/n]"
```

See [Seeding](#seeding) below for the full flow (admin account, demo-data opt-out, env-driven CI).

## Commands

Run from `apps/api`, or `pnpm --filter @agora/api <script>` from the repo root:

```bash
pnpm dev                  # tsx watch -> http://localhost:4000/v7  (loads .env via dotenv)
pnpm typecheck            # tsc --noEmit  — run before considering work done
pnpm build                # tsc -> dist/
pnpm db:generate          # after editing src/db/schema/*.ts -> a new migration in drizzle/
pnpm db:migrate           # apply migrations (idempotent: journal skips applied; safe to re-run)
pnpm test                 # unit tests (no DB)
pnpm test:integration     # integration tests (needs TEST_DATABASE_URL — a dedicated cloud DB)
pnpm seed                 # create the admin login + (optionally) seed demo content — see Seeding
```

## Seeding

Two layers, run in order. The first is pure SQL against the DB; the second drives the **running API**
over HTTP as the seeded admin. The commands below are the **host-checkout** flow (`pnpm` + `psql`); for a
Docker deploy see [Seeding a running container](#seeding-a-running-container-docker) below.

**1. Database fixtures (`seed.sql`).** Creates the tenant/`projects` row everything else needs and
asserts the triggers/RPC are wired. Run it once against a migrated DB (or use `pnpm genesis`, which
drops → migrates → seeds this for you):

```bash
url=$(grep '^DATABASE_URL=' .env | cut -d= -f2-); psql "$url" -v ON_ERROR_STOP=1 -f scripts/seeds/seed.sql
```

**2. Admin login + demo content (`pnpm seed`).** With the server running, `pnpm seed` runs the
seeders in `scripts/seeds/` in order:

```
00-seed-auth-admin.mjs     ← creates the admin login (prompts ONCE for email + password)
01-confirm-demo-data.mjs   ← "Seed demo content now? [Y/n]"  — "no" stops here, cleanly
02 … 04 + seed-*-post.mjs   ← the demo content (sample posts, comments, images)
```

- **The admin account.** `00-seed-auth-admin.mjs` asks for an email + password **once**, then seeds the
  backend the project is configured for (`projects.auth_provider`): a native `auth_credentials` row
  (in-API argon2) or a confirmed Supabase user. The other backend is skipped automatically. Press
  **Enter** at the password prompt to accept the demo default (`agora-admin@agora-oss.org` /
  `DemoPass123!`) — what the demo app and the post-seeders sign in as; a password you **type** is hidden.
  Re-running is safe: it reports "already exists" and changes nothing (pass `--reset` to set a new
  native password). It needs privileged credentials — `DATABASE_URL` (native) and/or
  `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` (Supabase) — so it's an out-of-band operator action.
- **The demo-data gate.** `01-confirm-demo-data.mjs` asks whether to seed the demo CONTENT. Answer
  **no** and the run stops there (admin already created) — the remaining content seeders are skipped
  cleanly, not failed.
- **The second admin: `demo-admin@agora-oss.org` / `DemoAdmin123!`.** Distinct from the account above,
  and seeded by a different layer — it's a **manifest user** (`seed.json` → `users[]`) carrying
  `roles: ["owner"]`, created by `03-seed-engine.mjs`, so it lives **behind the demo-data gate**
  (answer "no" → no demo-admin). Its power is a `project_roles` **owner** grant: within-project
  god-view with no `.env` edit, unlike `00`'s account which is only privileged if you add it to
  `OPERATOR_EMAILS`. The grant is written straight to the DB because `POST /roles` is owner-gated and a
  fresh project has no owner to authorise the first grant — this is the bootstrap. Role flags are
  stamped into the access JWT at mint/refresh, so the grant takes effect on the **next token refresh**
  (the engine's sign-in token predates it). Any manifest user can carry `roles`
  (`owner` | `admin` | `steward`) and a per-user `password` overriding `meta.defaultPassword`; an
  unknown role aborts the run. Idempotent via `project_roles_unique`.
- **Internet-public post.** A manifest post may carry `"public": true`, which the engine's
  **visibility** phase publishes through the real privileged action
  (`PATCH /entities/:id/visibility`) — so the seed exercises the same authority and ladder checks a
  human operator hits, rather than writing `is_public` directly. The phase runs *after* comments, so
  a post is only world-readable once its thread is whole, and it re-signs-in a user holding
  `owner`/`admin` first (the token cached during the users phase predates the role grant and would
  `403`). The post must already be community-public — spaceless, or in a `readingPermission:
  "anyone"` space — or the ladder rejects it with `400 entities/not-community-public`.
- **Pinned entity id.** A post may carry a fixed `"id"` so links can be hardcoded. Nothing in the API
  accepts a client-supplied id and rewriting one afterwards is unsafe — five tables FK `entities.id`
  with no `ON UPDATE`, and the embedding write is fire-and-forget — so **pinned posts are inserted
  straight into the DB**, the same escape hatch the roles grant uses. Consequences: a pinned post
  can't also carry `image`, and it isn't queued for embedding (so it won't appear in semantic
  search). Everything downstream — comments, reactions, publishing — still goes through the normal
  HTTP API. *The shipped manifest doesn't use this;* the default public entity is the homepage
  anchor below, which is addressable by the stabler `foreignId` instead.
- **The shipped internet-public entity is the homepage anchor** (`04-seed-homepage-comments.mjs`),
  not a manifest post. It is created/found by `foreignId: "homepage-comments"` (stable across
  installs — `useEntity({ foreignId: "homepage-comments" })`), published internet-public through the
  same `PATCH /entities/:id/visibility` action, and seeded with a short thread by manifest users so
  the public surface has something to show. Each step is independently idempotent: creation skips if
  the anchor exists, publishing skips if it's already public, the thread skips if any comment
  exists. Publishing needs the seed admin to be an operator — `OPERATOR_EMAILS` in the dev and
  selfhost templates already contains `agora-admin@agora-oss.org`; a deployment that changed it gets
  a warning and an unpublished (but working) anchor rather than a failed seed. Its uuid is **not**
  fixed — the script prints it, along with the ready-to-curl anonymous URLs.
- **Demo content** (`02`–`04` + `seed-*-post.mjs`) is each idempotent (skips if its row exists), so the
  content layer is safe to re-run. **Exception:** the graph world (`03-seed-engine.mjs`, also runnable
  standalone via `node scripts/seeds/03-seed-engine.mjs`) is **not** idempotent — re-running duplicates
  it; genesis first. (Its users and role grants *are* safe to re-run; it's the posts and reactions that
  duplicate and toggle.)

**Non-interactive / CI.** Every prompt has an env override, so `pnpm seed` runs unattended:

```bash
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='…' \  # skip the admin prompt (DEMO_EMAIL/DEMO_PASSWORD also accepted)
SEED_DEMO_DATA=1 \                                 # 1/yes = seed content, 0/no = admin only (skip the gate prompt)
pnpm seed
```

### Seeding a running container (Docker)

The commands above assume a host checkout with `pnpm` + `psql`. In a Docker deploy you have neither
inside the app image — the slim runtime ships **no `pnpm` and no `psql`** — but the seed scripts **are**
bundled (`pnpm deploy` copies `scripts/` into the image at WORKDIR `/app`). So run them with `node` —
either a **one-off container** (`docker compose run --rm agora …`) for steps that only need the DB, or,
for steps that call the API over HTTP, `docker compose exec agora …` **inside the already-running
container** (where `localhost:4000` is the server). Both inherit the `agora` service's `.env`, so
`DATABASE_URL` and friends are already set. Add `-it` (`run`) / omit `-T` (`exec`) when a step prompts;
pass the env overrides above to run unattended. (For the prod compose, prefix each command with
`-f docker-compose.prod.yml`.)

```bash
# 1. Schema + DB fixtures. genesis.mjs runs the migrations AND applies seed.sql (the tenant/project row
#    + trigger/RPC validation) in-process — no psql needed. ⚠ It DROPS then rebuilds, so it's the FRESH /
#    first-boot path (and guards a protected cloud target — run with -it to answer its confirm prompt).
docker compose run --rm -it agora node scripts/genesis.mjs
#    Existing DB you don't want to wipe? Apply just new migrations instead (non-destructive; the project
#    row already exists): docker compose run --rm agora node scripts/migrate.mjs

# 2. Admin login + optional demo content (node — no psql). seed.mjs seeds the admin credential first
#    (straight to the DB via DATABASE_URL), then the GATED demo content. The demo posts drive the API over
#    HTTP, so run these with `exec` INSIDE the already-running `agora` container (bring the stack up first:
#    docker compose up -d) — there `localhost:4000` IS the server. With a one-off `run` container it isn't
#    (localhost would be that container), so the posts would ECONNREFUSED :4000.
docker compose exec agora node scripts/seeds/seed.mjs                                  # prompts (admin, then "seed demo? [Y/n]")
```

For the full container deploy sequence (migrate → bootstrap operator → optional demo), see
[`docs/SELF-HOSTING.md`](../../docs/SELF-HOSTING.md).

## Configuration (`.env`)

`@agora/api` loads **`apps/api/.env`** (`dotenv`, from this package's dir) — `cp ../../.env.dev.example .env`
(or `.env.selfhost.example` — see the root README → Environment files) here to start. Only `DATABASE_URL`
is strictly required; the rest gate specific features and are validated as optional (empty strings are
treated as unset). (Want one env file across all the apps? See
[Environment files](../../README.md#environment-files) in the repo README.)

```ini
# Database — Supabase transaction pooler (:6543). The only hard requirement.
DATABASE_URL=postgresql://postgres.<ref>:<pw>@<region>.pooler.supabase.com:6543/postgres

# Supabase Auth + Storage (enables password auth, OAuth, uploads)
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=sb_secret_...        # admin auth ops
SUPABASE_ANON_KEY=sb_publishable_...           # user auth (signUp / signIn / reset)

# Agora-issued tokens
ACCESS_TOKEN_SECRET=<random>                   # required — signs Agora access tokens (≥ 32 chars; `openssl rand -base64 48`)
ACCESS_TOKEN_TTL=1800                          # 30 m
MAX_UPLOAD_BYTES=26214400                      # max accepted upload size (default 25 MiB; 413 over it)
REFRESH_TOKEN_TTL=2592000                      # 30 d
REFRESH_TOKEN_GRACE_SECONDS=30                 # racing-tabs reuse grace window

CORS_ORIGIN=*
PUBLIC_BASE_URL=https://api.example.com        # this server's public origin; set behind a proxy (see OAuth below)

# Operators (deployment-wide admin god-view; comma-separated)
OPERATOR_USER_IDS=                             # profile UUIDs
OPERATOR_EMAILS=                               # case-insensitive emails

# Observability (wonder-logger; configured in wonder-logger.yaml)
LOG_LEVEL=info                                 # trace|debug|info|warn|error|fatal|silent
LOG_CONSOLE=aligned                            # aligned (dev, colorized) | json (prod; the Docker image sets json)
SERVICE_NAME=agora-api                         # service label in logs/traces/metrics
# OpenTelemetry (traces + metrics + OTLP log export). Point these at your collector; metrics also on :9464.
OTEL_TRACES_ENDPOINT=http://localhost:4318/v1/traces
OTEL_METRICS_ENDPOINT=http://localhost:4318/v1/metrics
OTEL_LOGS_ENDPOINT=http://localhost:4318/v1/logs
# OTEL_SDK_DISABLED=true                        # turn OpenTelemetry off entirely (no collector needed)
CRON_SECRET=                                   # gates the POST /internal/cron/* triggers (digests, recompute, token purge, security-ledger purge, security detection, …)

# Edge rate limiting (optional; off unless a max is set). Behind a proxy — client IP from X-Forwarded-For.
RATE_LIMIT_WINDOW_SECONDS=60                    # window length
RATE_LIMIT_MAX=                                # general per-IP cap per window (unset = no general limit)
RATE_LIMIT_AUTH_MAX=                           # stricter cap for /auth/* (unset = falls back to RATE_LIMIT_MAX)
RATE_LIMIT_TRUSTED_HOPS=1                       # trusted proxies in front; client IP = this many hops from the RIGHT of XFF
SECURITY_EVENT_RETENTION_DAYS=180              # days to keep sign-in/account events, security flags and alert records
SECURITY_ACTIVITY_RETENTION_DAYS=90            # signal ledger: days to keep hourly request counts (purge cron applies both)
SECURITY_ALERT_ALLOW_PRIVATE_TARGETS=false     # true lets security alerts reach private addresses, for every project
REDIS_URL=                                     # optional shared store for multi-replica limits (see "Redis ACL" below)

# Semantic search — Voyage AI (optional)
VOYAGE_API_KEY=pa-...
VOYAGE_MODEL=voyage-3.5
EMBEDDING_DIMENSIONS=1024

# Outbound embed throttle (optional abuse protection; per-project circuit breaker on Voyage calls).
# A stream is OFF until its *_SPIKE_RATE is set. When unset, RATE_MAX (elevated/warn) and RESUME_RATE
# (normal level) default to fractions of SPIKE_RATE — only SPIKE_RATE is needed to enable a stream.
# When a project's rate (req/sec averaged over the window) hits SPIKE_RATE it trips: write-path embeds
# are persisted to pending_embeddings (drained by POST /internal/cron/drain-embeddings), search-path
# embeds get 429 search/throttled. It reopens once the rate stays <= RESUME_RATE for RESUME_MS.
EMBED_THROTTLE_WINDOW_SECONDS=10               # rate-averaging window
EMBED_THROTTLE_WRITE_SPIKE_RATE=               # req/sec that trips the write breaker (unset = write throttle off)
EMBED_THROTTLE_WRITE_RATE_MAX=                 # elevated/warn line (default 0.6 × spike)
EMBED_THROTTLE_WRITE_RESUME_RATE=              # normal level to resume at (default 0.4 × spike)
EMBED_THROTTLE_WRITE_RESUME_MS=30000           # how long the rate must stay normal before resuming
EMBED_THROTTLE_SEARCH_SPIKE_RATE=              # req/sec that trips the search breaker (unset = search throttle off)
EMBED_THROTTLE_SEARCH_RATE_MAX=                # elevated/warn line (default 0.6 × spike)
EMBED_THROTTLE_SEARCH_RESUME_RATE=             # normal level to resume at (default 0.4 × spike)
EMBED_THROTTLE_SEARCH_RESUME_MS=30000          # how long the rate must stay normal before resuming
EMBED_THROTTLE_MAX_PENDING=                    # optional cap on the pending_embeddings backlog (unset = unbounded)

# RAG /search/ask — Anthropic (optional)
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-haiku-4-5-20251001
ANTHROPIC_MAX_TOKENS=64000

# Automated moderation (the services/scorer subsystem; optional). Gates POST /internal/moderation/apply,
# which the scorer calls to write back removals. See services/scorer/README.md.
MODERATION_SERVICE_SECRET=<random>             # shared secret for the scorer's write-back
```

### OAuth providers (Supabase Redirect URLs)

OAuth (GitHub, Google, …) is brokered through Supabase with PKCE. The server starts the flow by
asking Supabase to redirect back to **its own** callback —
`<public-origin>/v7/<projectId>/oauth/callback?aid=<state>` (`routes/misc.ts`, `startOAuth`). After
exchanging the code it mints Agora tokens and redirects the browser to the app's `redirectAfterAuth`
with `#accessToken=…&refreshToken=…` in the fragment.

**Behind a reverse proxy, set `PUBLIC_BASE_URL`.** The callback's `<public-origin>` is resolved as
`PUBLIC_BASE_URL` → else `X-Forwarded-Proto`/`X-Forwarded-Host` → else the raw request origin. With
TLS terminated at the proxy, the raw request origin is the internal `http://<internal-host>` (wrong
scheme *and* host), which won't match the allowlist and silently falls back to the Site URL. Set
`PUBLIC_BASE_URL=https://api.example.com` (the host clients reach) for a deterministic callback.

For the first hop to succeed, **Supabase → Authentication → URL Configuration → Redirect URLs**
must allow the **server's** callback — *not* the front-end app's origin:

```
https://<your-server-host>/v7/*/oauth/callback**
http://localhost:4000/v7/*/oauth/callback**
```

- Use the **API/server** host (where this server is deployed), not the SPA/demo host. The
  `redirect_to` is built from the server origin.
- `*` matches the project-id segment (Supabase treats only `.` and `/` as separators, so the UUID is
  covered). A trailing `**` is **required** — Supabase matches the *full* `redirect_to` including
  the `?aid=<state>` query the server appends, and a bare `…/oauth/callback` will not match (it
  silently falls back to your **Site URL** with `?code=…`, so the login dead-ends).
- The provider's own callback in its developer console (and the Supabase provider's "Callback URL")
  stays `https://<ref>.supabase.co/auth/v1/callback` — that's unrelated to this allowlist.

## Database

The schema lives in `src/db/schema/*.ts` and is the single source of truth. `drizzle-kit generate`
emits table DDL; anything Drizzle can't express (triggers, RPC, RLS, PostGIS) is a hand-written
custom migration, applied in journal order and written **idempotently** so re-runs are safe.
Migrations `0000`–`0019` cover extensions + enums + tables, PostGIS columns/indexes, denormalization
triggers, RPC functions (`toggle_reaction`, `hot_score`, `fetch_comment_thread`, `match_content`,
`space_readable`, …), RLS (deny-all backstop + public-read + authenticated self-access), refresh
tokens, project webhooks, OAuth state, content embeddings, feed + moderation config, and the
score-recompute function.

To change the schema: edit `src/db/schema/*.ts` → `pnpm db:generate` → `pnpm db:migrate`. Edit
triggers/functions/RLS/PostGIS by hand in their custom migration files.

## Handler conventions

These keep the contract intact — don't break them:

- **URL shape is fixed:** `/v7/:projectId/<domain>/...`. In a domain router, static routes
  (`/by-username`, `/root`, …) MUST be declared **above** `/:id` or Hono captures them.
- **Envelopes are contract.** Lists → `{ data, pagination }` via `paginate()`/`readPagination()`.
  Errors → throw `Errors.*` (→ `{ error, code, field? }`), never bare strings.
- **Shape every row** through `lib/shape.ts` — camelCase, Date→ISO, derive `userReaction`/`isSaved`,
  blank deleted comments. Don't return raw Drizzle rows.
- **Denormalized counts are trigger-maintained** — never recompute per request.
- **Ownership/role checks live in handlers.** The trust boundary is the server, not RLS.
- **Moderation visibility** — any new read path over moderatable content must apply `removedPolicy(c)`.
- **Logging:** use the shared `logger` (`lib/logger.ts`, Pino), never `console.*`. Pino arg order is
  data-object-FIRST: `logger.error({ err }, "msg")`.

## Testing

[Vitest](https://vitest.dev), two tiers:

- **Unit** (`src/**/*.test.ts`) — pure logic (shapers, validation, envelopes, HMAC), no DB.
- **Integration** (`test/integration/**`) — runs against a real dedicated cloud Postgres via
  `TEST_DATABASE_URL`, driving the app in-process with `app.request()` (plus a booted socket.io
  server for the chat realtime suites). Isolation is by `project_id`: each test mints its own
  project + users and cascade-cleans on teardown.

```bash
pnpm test                 # unit
pnpm test:integration     # integration (set TEST_DATABASE_URL first)
```

## Webhooks & digests

- **Project webhooks** (`lib/webhooks.ts`) — Replyke-style. Validation events (e.g.
  `entity.created`) are synchronous + blocking and HMAC-signed; the host replies with a signed
  `{ valid }` to allow or veto. `*.complete` events are fire-and-forget broadcasts. Configure via
  the project-admin endpoints; once configured, an unavailable receiver fails closed.
- **Space digests** (`lib/digests.ts`) — opt-in per space; an HMAC-signed `space.digest` of recent
  entities is POSTed to the space's own webhook on its scheduled hour. The trigger is decoupled from
  the work: run `scripts/send-digests.mjs` standalone (cron / launchd), or have an external scheduler
  (e.g. Supabase `pg_cron` + `pg_net`) hit the secret-gated `POST /internal/cron/digests`.

## Feed ranking

The feed is **pluggable and tunable** without putting any host code (or arbitrary SQL) in the
database. Ranking lives in a closed registry (`lib/ranking.ts`); algorithm names are a fixed enum and
every tunable is a validated, range-clamped *number*.

**Algorithms** (`GET /entities?sortBy=…`):

| `sortBy` | Ranks by | Storage |
|---|---|---|
| `hot` | time-anchored Reddit score (`hot_score`, denormalized `entities.score`) — recency + votes | stored, index-served, refreshed on vote |
| `top` | pure weighted-net votes, no time term (pair with `timeFrame` for "top this week") | live |
| `new` | recency | live |
| `controversial` | balanced disagreement (`least(up,down)`, then volume) | live |
| `decay` | **true exponential half-life** — `quality · 0.5^(age/halfLife)` | live (or stored via cron) |
| `gravity` | Hacker News — `(net−1)/(ageₕ+2)^G` | live |
| `wilson` | Wilson lower-bound confidence on up/(up+down) | live |
| `bayesian` | shrunk mean `(C·m+up)/(C+up+down)` | live |

**Layered configuration** (precedence: request → project → built-in defaults):

- **Per request** — `sortBy` plus optional `rankParams` (JSON scalar of numeric tunables, e.g.
  `?rankParams={"halfLifeHours":12}`), `rankAnchor` (pins the decay clock across paginated requests;
  the server echoes the resolved anchor back), and `rerank=true`.
- **Per project** — `projects.feed_config` jsonb (`lib/feed-config.ts`, 30s-cached), set via
  project-admin **`GET`/`PATCH /settings/feed`**:
  `{ defaultAlgorithm, decayMode, halfLifeHours, gravity, reactionWeights, diversity, rerankWebhook }`.

**Two decay models coexist.** `hot`/`top` use the stored, index-served score. True `decay` defaults
to **query-time** (accurate against `now()`); set `decayMode:"stored"` to have the cron snapshot the
evaluated half-life into `entities.score` (index-served, minutes-stale). The recompute job
(`recompute_decay_scores`/`recompute_scores`, orchestrated by `lib/recompute.ts`) runs standalone via
`scripts/recompute-scores.mjs` or the secret-gated `POST /internal/cron/recompute-scores`.

**Re-rank webhook (escape hatch).** With `feed_config.rerankWebhook` set and `?rerank=true`, the
server over-fetches a candidate pool, POSTs it HMAC-signed to the host app, and applies the returned
ordering — **fail-open** to the algorithm order on timeout/error (`lib/rerank.ts`).

## Rate limiting

Edge rate limiting is **off** until you set `RATE_LIMIT_MAX` (general per-IP/window) and/or
`RATE_LIMIT_AUTH_MAX` (stricter, for `/auth/*`). It's a fixed window (`RATE_LIMIT_WINDOW_SECONDS`,
default 60) mounted on `/v7/*`; over-limit → `429 { code:"common/rate-limited" }` + `Retry-After`.

**Client IP (spoof-resistant).** The key is the real client IP, read **`RATE_LIMIT_TRUSTED_HOPS` hops
from the right** of `X-Forwarded-For` — i.e. the entries your trusted proxies actually appended, never
a client-supplied left-most value. Set it to the number of trusted proxies in front of the app: **1**
for a single edge — the bundled Caddy front door (`docker compose --profile supabase`) or one CDN/LB; **2**
when you chain two proxies (e.g. a CDN in front of the Caddy front door). Falls back to `X-Real-IP` then
`"unknown"`. The parser (`clientIp`) lives in `@agora/core/lib/client-ip`; the signal ledger reads
the same `X-Forwarded-For` hop but never `X-Real-IP`, and records no address when the chain is short or the
entry isn't a valid IP ([docs/SECURITY.md](../../docs/SECURITY.md#-what-agora-records-about-requests)).

**Multi-replica (optional Redis).** The default store is in-process, so behind **N** replicas the
ceiling is ~N×limit. Set **`REDIS_URL`** to count in a shared store instead, so the cap holds across
replicas. A single replica needs no Redis. If Redis is unreachable the limiter **fail-opens** to
in-memory (it never 500s a request). In Docker, `docker compose --profile supabase --profile scale up` starts a bundled
`redis` service.

### Redis ACL

> The full Redis story — both consumers (this limiter **and** the disabled-account/suspension index),
> how secure-chat depends on it, and the combined ACL — is in [`docs/REDIS.md`](../../docs/REDIS.md).

The limiter is the *only* thing that touches Redis **on a single-replica deploy**, and it uses a tiny,
fixed command set on keys under the **`rl:`** prefix. Lock the connecting user down with a least-privilege [ACL]:

- **Keys:** `rl:*` only.
- **Commands:** `EVAL` (one atomic fixed-window Lua script) which calls **`INCR`**, **`PEXPIRE`**,
  **`PTTL`**. Nothing else — no reads of other keys, no `KEYS`/`SCAN`/`FLUSH`/`CONFIG`, no `INFO`
  (the client sets `enableReadyCheck:false`, so the ready-probe `INFO` isn't needed).

```bash
# Redis 6+ — create a dedicated, least-privilege user for the rate limiter:
ACL SETUSER agora-rl on >REPLACE_WITH_STRONG_PASSWORD \
    resetkeys ~rl:* \
    resetchannels \
    nocommands +eval +incr +pexpire +pttl

# Then point the app at it (note the username):
#   REDIS_URL=redis://agora-rl:REPLACE_WITH_STRONG_PASSWORD@redis:6379
```

Persist it in `redis.conf` (`user agora-rl on >… ~rl:* resetchannels -@all +eval +incr +pexpire +pttl`)
or `ACL SAVE` if you use an `aclfile`. The bundled compose `redis` runs with no persistence and the
default user — fine for a trusted internal network; add the ACL when Redis is shared or exposed.

[ACL]: https://redis.io/docs/latest/operate/oss_and_stack/management/security/acl/

## Docker

The api ships a multi-stage `Dockerfile` (`node:22-slim`; **built from the repo root** since it
depends on the `@agora-server/contract` workspace package — `pnpm deploy` bundles a prod-only standalone,
run as a non-root user with a `/health` healthcheck). Postgres/Auth/Storage are on Supabase, so
there's no local DB to run — the container just needs your `.env`. `/health` returns `build` (the release,
e.g. `"0.24.2"`) beside `version` (the API contract version, always `"v7"`).

```bash
# build context = repo root
docker build -f apps/api/Dockerfile -t agora-api .
docker run  --rm --init --env-file .env -p 4000:4000 agora-api

# apply migrations as a one-off task (drizzle-kit-free, runtime deps only)
docker run  --rm --env-file .env agora-api node scripts/migrate.mjs
```

Migrations are applied via `scripts/migrate.mjs` (uses only runtime deps), so they run as a
**separate one-off task or init step rather than on container boot** — scaling to multiple replicas
won't race migrations against each other. See the [root README](../../README.md#docker) for the full
`docker compose` stack (api + admin + moderator).

## License

[Apache-2.0](../../LICENSE) — matching Replyke.
