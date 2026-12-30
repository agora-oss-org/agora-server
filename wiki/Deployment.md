# Deployment

Agora ships a root `docker-compose.yml` that builds and wires the whole stack with a **two-axis profile
model**, so a bare `docker compose up` starts nothing — you compose the deploy you want.

> 📋 Start with
> [`docs/CHEAT-SHEET.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/CHEAT-SHEET.md) —
> it maps every deployment recipe to the env vars it needs and where to obtain each value.

## The two axes

**Axis 1 — data plane + API (required, pick exactly one):**

- `--profile supabase` — external Supabase Postgres + Storage.
- `--profile selfhost` — local Postgres + MinIO + a bundled **GoTrue** (Supabase Auth as its own
  container: email+password AND Google/GitHub/Apple SSO, no cloud), fully self-contained. ⚠️ The
  "local Postgres" here is the **`supabase/postgres` image** (the Supabase Postgres *distribution*),
  not a vanilla Postgres — Agora's migrations require its bundled extensions (pgvector, PostGIS,
  pgmq, pgcrypto) and the `anon`/`authenticated`/`service_role` roles + `auth.uid()`. Self-hosting
  drops the Supabase **cloud** (hosted DB / Auth / Storage), not the Supabase Postgres *image*.

Either one brings up the API itself: `agora` (`:4000`), the Caddy front-door `proxy`, and `cron`.

**Axis 2 — optional add-ons (compose freely on top):**

- `--profile scorer` — moderation + social-graph subsystem (scorer ×3 + Neo4j).
- `--profile secure-chat` — the E2E delivery process + Redis.
- `--profile scale` — Redis as the cross-replica rate-limit store.
- `--profile full` — every functional add-on at once (scorer + secure-chat).
- `--profile observability` — the bundled Grafana Alloy → Tempo/Mimir/Loki/Grafana stack (see below).
- `--profile demo` — pulls the [`agora-demo`](https://github.com/jenova-marie/agora-demo) SDK harness and
  serves it behind the front door at `/demo/`, auto-wired to the local API (a one-command evaluator).

```bash
docker compose --profile supabase up --build         # just the API, Supabase-backed
docker compose --profile selfhost up --build         # just the API, self-contained
docker compose --profile full --profile supabase up  # everything, Supabase-backed
docker compose --profile secure-chat up --build      # standalone secure-chat (remote DATABASE_URL, no API)
docker compose --profile selfhost --profile demo up  # API + the SDK demo harness at /demo/
```

## Environment & configuration

Agora ships **one complete env template per compose file** — copy the one that matches how you run it:

| Template | Compose file | Data plane |
|---|---|---|
| `.env.dev.example` | `docker-compose.dev.yml` | host-run app (dev) |
| `.env.selfhost.example` | `docker-compose.yml` | container from source (local Postgres + MinIO) |
| `.env.prod.example` | `docker-compose.prod.yml` | pulled production image |

Each defaults to a **local Postgres + MinIO**, with cloud Supabase as a commented in-file switch. Pick
one and `cp` it to `.env`. The `docker-compose.prod.yml` service definitions **no longer use
`env_file`** — every consumed var is enumerated explicitly (`${VAR:?required}` / `${VAR:-default}`), so
no secret has to live in a `.env` on disk for a prod deploy (values come from the process environment:
shell export / systemd / Swarm / K8s secret injection). Full var-by-var reference:
[`docs/CHEAT-SHEET.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/CHEAT-SHEET.md).

A few deploy-significant knobs beyond the data plane:

- **`CONTENT_DELETE_MODE` (default `hard`)** — out of the box, deleting an entity / comment /
  event truly `DELETE`s the row (FK cascades take dependents) **and removes its uploaded media
  from storage**. Set `CONTENT_DELETE_MODE=soft` to keep the previous recoverable-tombstone behavior
  (media stays in the bucket). A standard chat message, or a whole standard chat, is hidden from
  everyone and kept in either mode, its files moved to a new address. There is no retention limit. See [[Security]].
- **Native-auth email** — when `DEFAULT_AUTH_PROVIDER=native`, the confirm/reset/resend flows **require
  `AUTH_EMAIL_LINK_ALLOWED_ORIGINS`** (an allowlist of client origins the emailed link may point at) or
  they fail closed with `503 auth/email-not-configured`. A client's `emailRedirectTo` is validated
  against it (open-redirect guard), so a multi-front-end deploy sends each user's link back to the site
  they signed up on. Native transactional email goes out over **Postmark** (`POSTMARK_*`);
  Supabase-backed auth brokers its own emails and is unaffected.
- **Bundled GoTrue (SSO)** — the selfhost data plane runs Supabase Auth as its own container. Ops
  facts that bite: its DB role must exist *before* first boot (`supabase/postgres` → the
  `deploy/db/init-auth-role.sql` first-boot script, existing volumes need a one-time `ALTER ROLE`;
  any other Postgres → `apps/api/scripts/bootstrap-gotrue-role.sql`); `GOTRUE_JWT_SECRET` and the
  API's `SUPABASE_ANON_KEY`/`SUPABASE_SERVICE_ROLE_KEY` are **one** generated trio; the API reaches
  GoTrue only through the proxy image's internal `:9998` shim (`SUPABASE_URL=http://proxy:9998`),
  so the proxy image must be current; every front end (the admin included) goes in **both**
  `GOTRUE_URI_ALLOW_LIST` and `OAUTH_REDIRECT_ALLOWED_ORIGINS` — and `GOTRUE_URI_ALLOW_LIST` needs
  the **API** origin too, globbed `/**` (a `/*` entry matches one path segment, so GoTrue silently
  drops the deeper `/v7/:projectId/oauth/callback` and dead-ends at `GOTRUE_SITE_URL`); GoTrue sends its own email
  (`GOTRUE_SMTP_*`, or `GOTRUE_MAILER_AUTOCONFIRM=true` for trials); Apple's client secret expires
  every ≤180 days; and existing projects stay on native auth until
  `migrate-native-to-gotrue.mjs` is run against a healthy GoTrue. Full checklist + troubleshooting
  table: [`docs/SELF-HOSTING.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/SELF-HOSTING.md#sso--social-login-bundled-gotrue).
- **Push notifications** — set the `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` trio to
  enable Web Push dispatch (unset → push is a no-op); FCM/APNs providers are credential-gated. See
  [[API & Contract|API-Contract]].
- **Settings-read-only operator** — `OPERATOR_RO_EMAILS` (comma-separated emails) marks accounts
  that get the operator/admin view but can't save settings or grant/revoke roles
  (`403 settings/read-only`) or read the security ledger (`403 security/ledger-denied`). Powers a shared
  demo login without risking the deployment's own config. Unset = off.
- **Security ledger** — Agora always records sign-in/account events (IP, user agent, attempted email) and
  hourly request counts per account and IP; there is no off switch. `SECURITY_EVENT_RETENTION_DAYS`
  (default 180, also for security flags and alert records) and `SECURITY_ACTIVITY_RETENTION_DAYS` (default 90)
  set how long rows are kept, applied by
  a daily job in the bundled `cron` service — which needs `CRON_SECRET`, or nothing expires. Reflect this
  in your privacy notice. See [[Security]].
- **Security detection** — the bundled `cron` service runs the detection rules every 2 minutes; it needs `CRON_SECRET`.
  Flags appear in the admin app's Security tab. Set an alert address in Settings → Security, or nobody is told.
  `SECURITY_ALERT_ALLOW_PRIVATE_TARGETS` (default `false`) lets alerts reach private addresses, for every project on the
  deployment. See [[Security]].

## The front door (Caddy)

The `proxy` service is a **Caddy** front door — the single public entrypoint. It terminates TLS with
**automatic Let's Encrypt** certs (auto-renewed), serves the admin SPA (baked into its image), routes
every service, and adds HSTS + security headers, a body-size cap, and an authoritative
`X-Forwarded-For`. For a real domain set `SERVER_NAME=your.domain` (DNS → this host so ACME can
validate on `:80`) and `RATE_LIMIT_TRUSTED_HOPS=1` (the same value for the API and secure-chat: it also
decides which IP the security ledger records). With a CDN, load balancer or another reverse proxy in front
of Caddy, also set `TRUSTED_PROXIES` to the range it connects from and raise the hop count to match.

- ⚠️ **ACME defaults to Let's Encrypt _staging_** (untrusted certs, but safe against prod rate limits
  while you validate DNS/firewall). Set `ACME_CA=https://acme-v02.api.letsencrypt.org/directory` for
  real, browser-trusted certs before going live.
- Plain HTTP behind your own TLS terminator: `SERVER_NAME=:80`.
- **`AGORA_PUBLIC_APP_URL`** — origin of your **public consumer app** (the community front end your
  users actually visit). The admin builds its "Open in app" deep links on reports, AI flags, and steward
  cases from it; unset, they fall back to `http://localhost:5174/` (the local demo dev server), so set it
  on any real deploy. Read at **runtime**, like every admin setting: the admin SPA is a static Vite
  build baked into the image, so its `VITE_*` vars are fixed at build time and unreachable on a *pulled*
  image — these values instead come from `/config.js`, which the proxy's entrypoint rewrites from its env
  on every start. So `AGORA_PUBLIC_APP_URL=https://community.example.com/ docker compose up -d proxy`
  retargets a running deployment with no rebuild.
- **`AGORA_ADMIN_*`** — the rest of the admin's settings, same runtime seam, all optional (unset keeps
  the image's built-in default): `AGORA_ADMIN_PROJECT_ID` (which project this admin manages),
  `AGORA_ADMIN_API_BASE_URL` / `AGORA_ADMIN_MODERATOR_BASE_URL` (default to same-origin `/v7` and
  `/moderator` through this proxy), `AGORA_ADMIN_SOCIAL_GRAPH_ENABLED` (shows the Social tab — only
  useful where `NEO4J_URI` is wired up), `AGORA_ADMIN_SETTINGS_READ_ONLY` (**UI guard only, not a
  security boundary** — the server enforces via `OPERATOR_RO_EMAILS`), and
  `AGORA_ADMIN_DEMO_EMAIL` / `AGORA_ADMIN_DEMO_PASSWORD` for the one-click demo login
  (⚠️ **public** — served to every visitor; point them at the shared demo account only).
  Full table: [`apps/admin/README.md`](https://github.com/agora-oss-org/agora-server/blob/root/apps/admin/README.md).
- Tor / bring-your-own-cert: the `Caddyfile.onion` static-cert variant (via `CADDYFILE`).
- Custom routing / extra site blocks, and overriding the baked config via bind mounts:
  [`deploy/proxy/README.md`](https://github.com/agora-oss-org/agora-server/blob/root/deploy/proxy/README.md).

## Self-hosting (no Supabase)

The `selfhost` data plane runs the *same* server fully self-contained via provider seams — a bundled
**GoTrue** auth container (`DEFAULT_AUTH_PROVIDER=supabase` pointed at the local GoTrue behind the
Caddy front door: email+password AND Google/GitHub/Apple SSO, with `SUPABASE_PUBLIC_AUTH_URL`
supplying the public origin for browser-facing OAuth URLs and `OAUTH_REDIRECT_ALLOWED_ORIGINS`
gating where the callback may hand tokens back to; the bundled admin SPA can show the same provider
buttons via `AGORA_ADMIN_OAUTH_PROVIDERS`; Agora's **native** backend remains the no-extra-container
alternative) + **S3-compatible** storage (`STORAGE_PROVIDER=s3` → MinIO/AWS) + a local Postgres. "No Supabase" means **no Supabase cloud** — the local DB is still the
`supabase/postgres` distribution (required for pgvector/PostGIS/pgmq + the `auth` roles; a vanilla
Postgres won't migrate). See
[`docs/SELF-HOSTING.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/SELF-HOSTING.md).

## Supporting infrastructure

- **Redis** (optional) — the suspension index and a shared rate-limit store; required for some add-ons.
  [`docs/REDIS.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/REDIS.md).
- **Neo4j / DozerDB** (optional) — backs the [[Social Graph]]; setup, plugins, memory tuning, TLS:
  [`docs/DOZERDB.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/DOZERDB.md).

## Observability (optional)

Every service (the API, secure-chat, and the Python scorer) is OpenTelemetry-instrumented — traces,
metrics, and logs with trace↔log correlation. Telemetry is **off by default** (bare deploys stay dark);
`OTEL_SDK_DISABLED=false` is the single on-switch. `--profile observability` brings up a bundled,
self-contained **Grafana Alloy → Tempo / Mimir / Loki / Grafana** stack with the apps' exporters
pre-wired and two Agora dashboards (Overview + Logs) auto-provisioned, or you can point the OTLP/scrape
endpoints at your own collector. Full guide:
[`docs/TELEMETRY.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/TELEMETRY.md).

## Upgrading and going back

Take a database backup, stop every API replica, run the migrations, then start only new ones. The operator notes of each
release are under "Upgrading" in [`CHANGELOG.md`](https://github.com/agora-oss-org/agora-server/blob/root/CHANGELOG.md).

**After the release that adds migrations `0068` to `0077`, never start an older API again, not even one old replica beside
the new ones.** It runs without an error, but ignores `conversations.deleted_at` and `files.relocated_at`: deleted chats
open again to their members, who are also given the new, secret addresses of deleted messages' files. That can't be
undone. If something is wrong, fix forward. A database backup from before that upgrade stops matching the storage
bucket at the first file sweep, minutes after the start. Update the `secure-chat` image together with the API.

## Production images

A `docker-compose.prod.yml` pulls pre-built multi-arch images (GHCR + Docker Hub) instead of building
locally. Images are published on version tags by the `docker-publish` workflow. Release/versioning
process: [`docs/RELEASE.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/RELEASE.md).
