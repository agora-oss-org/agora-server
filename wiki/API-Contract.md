# API & Contract

Agora's entire reason to exist is that the forked SDK's typed hooks (`useEntity`, `useComments`,
`useChat`, …) work **unchanged** against your own server. So the API contract is non-negotiable: match
it exactly, or the SDK breaks.

> **The contract is the constraint.** Any change to request/response shapes, REST paths, or socket.io
> events must keep [`agora-sdk`](https://github.com/jenova-marie/agora-sdk) working 1:1.

## The two source-of-truth documents

- **[`docs/MANIFEST.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/MANIFEST.md)** —
  the contract: every REST endpoint (method + path, marked ✅ SDK-confirmed vs 🔶 inferred), the
  socket.io event names, and the auth / pagination / error envelopes. This is the checklist.
- **[`docs/MODELS.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/MODELS.md)** —
  field-level response shapes; the source of truth for both API output and the database schema.

These are mirrored 1:1 by the shared `@agora-server/contract` package (TS types + zod schemas), which
both the server and the admin app consume — so a type can't drift from the docs without the build
noticing.

## Conventions at a glance

- **URL shape is fixed:** `/v7/:projectId/<domain>/...`.
- **Envelopes are contract.** Lists return `{ data, pagination }`; errors return `{ error, code, field? }`.
  (The connections module uses a different pagination shape — see MANIFEST.)
- **Auth:** private by default — every `/v7/:projectId/*` request requires a valid token (the auth
  wall); anonymous → `401`, suspended → `403 auth/suspended`, except the pre-sign-in allowlist
  (`/auth/*`, OAuth authorize/callback, `/projects/lean`, the VAPID public key, the dev JWT-signing
  stub). Agora mints short-lived access tokens + rotating refresh tokens (see [[Security]]).
- **Realtime is socket.io** — event names stay byte-identical to the SDK's socket types. Beyond chat
  message fan-out, every authenticated socket auto-joins a per-user room and receives a
  `notification:created` event, so the bell/badge updates live for every notification type. The same
  per-user rooms carry a live **conversation inbox** — `conversation:created` plus `message:created`
  fan-out (so a new DM or a reply surfaces without a poll) and connection request/accept notifications.
  Optional cross-replica fan-out via Redis when `REDIS_URL` is set.

## Agora extensions

Beyond the 1:1 Replyke surface, Agora adds first-party domains that follow the same envelopes, auth,
and `/v7/:projectId/...` shape (contract in `docs/MANIFEST.md`):

- **Events** (`§events`) — community events with RSVPs, invites, and co-hosts, visibility-tiered
  (`public | members | invite`). See [[Governance]] for the enforcement model.
- **Push notifications** (`§push-notifications`) — a device registry (Web Push / FCM / APNs) that
  mirrors a push-worthy allowlist of in-app notifications to background sends; gated by the `VAPID_*`
  env trio (see [[Deployment]]). Per-user opt-out preferences (`§push-notifications`) let a user
  disable specific notification types.
- **User matching** (`§match`) — `POST /match/users` currently ships the request contract only
  (validated `passive`/`directed` modes) and always resolves `{ results: [] }`; the real
  facet/embedding matching engine is a future spec.
- **Internet-public entities** (`§entities`, `§public`) — privileged `PATCH /entities/:id/visibility`
  (`{ public: boolean }`; operator/project-admin/space-owner/space-admin only, ladder-validated
  against the space's reading permission) flips an entity onto the visibility ladder's top rung.
  Once `public: true`, the entity + its comments become readable with **no auth token** via
  `GET /v7/:projectId/public/entities/:id` (+ `/comments`, `/comments/thread`) — the only anonymous
  prefix on the auth wall besides `/auth/*`. An anchor can also be addressed by the host app's own
  key — `GET /public/entities/by-foreign-id?foreignId=…` — which is the walled lookup's anonymous
  mirror, minus `createIfNotFound` (this surface never creates a row). Every `/public/*` route
  re-derives the gate live and 404s (never 403s) the instant it goes false. Because the surface exists to be embedded by third
  parties, its success responses are shared-cacheable (`s-maxage=300`) and `ETag`-revalidated while
  staying browser-revalidated (`max-age=0`) — so an un-publish reaches anyone who reloads
  immediately, and a CDN within 300s.

- **Signal ledger** (`§admin/security`) — project-admin reads over recorded security evidence:
  `GET /admin/security/events` (sign-in and account events) and `GET /admin/security/activity` (hourly
  request counts), filterable by account, IP and time; `GET /admin/security/flags` (what the detection rules
  raised; dismiss and annotate) and `GET /admin/security/status`. `GET` / `PATCH /settings/security` tunes the rules
  and the alert address, and `POST /admin/security/alerts/test` sends a sample; changing and testing need a project
  owner. All refused to settings-read-only logins. See [[Security]].

New contract-affecting behavior is announced in-band: legacy sort aliases (e.g. `sortBy=new`) now emit
an **RFC 8594 `Deprecation`** response header rather than breaking, so SDK consumers get a migration
window.

## Why a fork?

The published Replyke SDK hardcodes `https://api.replyke.com/v7`. `agora-sdk` repoints that base URL;
because it does, the URL shape, token semantics, envelopes, response object shapes, and socket event
names all line up 1:1 with this server. That's the whole point. More in [[Ecosystem]].

## Forward-looking changes

Proposed contract-affecting changes (tagged by compatibility impact) are tracked in
[`docs/PROPOSED.md`](https://github.com/agora-oss-org/agora-server/blob/root/docs/PROPOSED.md).
