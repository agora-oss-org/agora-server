# Agora — Build Manifest

> The concrete contract Agora's server must implement to be consumed **1:1** by the client SDK,
> [`jenova-marie/agora-sdk`](https://github.com/jenova-marie/agora-sdk) — a fork of `@replyke/core`
> (Apache-2.0, `github.com/replyke/monorepo`) already repointed at an Agora server. Source extracted
> from the upstream SDK, commit fetched 2026-05-22.
>
> Legend: **✅ SDK-confirmed** = method+path read straight from SDK call sites.
> **🔶 inferred** = path seen in SDK but method/shape assumed from REST convention or
> the RTK-Query layer; verify against the published OpenAPI spec at `/openapi/v7`.

---

## 0. The client SDK (already forked + repointed)

**You do not need to fork or patch anything** — that work is done in
[`jenova-marie/agora-sdk`](https://github.com/jenova-marie/agora-sdk) (published under the `@agora-sdk/*`
scope). As a consumer you only point the SDK at your server via the base-URL env var:

```
VITE_API_BASE_URL   = https://YOUR_HOST/v7     # Vite
REACT_APP_API_BASE_URL = https://YOUR_HOST/v7  # CRA / React Native
# defaults to http://localhost:4000/v7
```

The socket origin is derived from that base URL, so realtime follows the same setting.

**For reference only** — what the fork repointed. The published Replyke SDK hardcoded
`https://api.replyke.com/v7` in spots the env var alone didn't cover; `agora-sdk` already patched
each one, so this table documents *what changed*, not work you need to do:

| File | Constant | Repointed (done in agora-sdk) |
|---|---|---|
| `config/axios.ts` | `export const BASE_URL = "https://api.replyke.com/v7"` | base URL env / your host + `/v7` |
| `utils/env.ts` | `getApiBaseUrl()` fallback `'https://api.replyke.com/v7'` (×3) | base URL env / your host |
| `hooks/search/useAskContent.ts` | hardcoded semantic-search URL | base URL env / your host |
| `context/chat-context.tsx` | `getSocketUrl()` origin (derived from BASE_URL) | your socket host |
| OAuth sign-in hook (`react-js`) | hardcoded origin | base URL env / your host |

(The RTK-Query layer, `store/api/baseApi.ts`, already respected
`VITE_API_BASE_URL` / `REACT_APP_API_BASE_URL` upstream.)

---

## 1. Global contract (must match exactly)

**URL shape:** `https://YOUR_HOST/v7/:projectId/<endpoint>` — `projectId` is the first
path segment after `/v7`.

**Auth header:** `Authorization: Bearer <accessToken>`.
- access token TTL **30 min**, refresh token TTL **30 days**
- refresh-token **rotation with reuse detection**: each refresh revokes the old token &
  issues a new one; replaying a spent token revokes the whole token family; **30s grace**
  window for racing tabs
- external auth: verify an **RS256** JWT against a per-project public key — claims
  `sub`, `iss` (project id), `aud: "replyke.com"`, `userData` — then mint your own pair

**Private by default (auth wall).** EVERY endpoint under `/v7/:projectId/*` requires a valid
`Authorization: Bearer` token — anonymous → `401`, suspended account → `403 auth/suspended` — with
exactly one exception set, the pre-sign-in allowlist (`AUTH_WALL_ALLOWLIST`,
`packages/core/src/middleware/auth.ts`): `/auth/*`, `/oauth/authorize`, `/oauth/callback`,
`/projects/lean`, `/push-notifications/vapid-public-key`, `/crypto/sign-testing-jwt/v2`.
Per-route auth notes below are therefore redundant for project-scoped routes and kept only where
a stricter role (operator/project-admin/host) applies. The secure-chat service mounts the same
wall. The root-mounted connections module requires auth on every route independently of it.

**Pagination envelope** (offset-based, `?page=&limit=`):
```json
{ "data": [ ... ],
  "pagination": { "page": 1, "pageSize": 20, "totalPages": 5, "totalItems": 93, "hasMore": true } }
```
> ⚠️ Note: the **connections** module uses a *different* pagination shape
> (`{ currentPage, totalPages, totalCount, hasNextPage, hasPreviousPage, limit }`) — see §3.

**Error envelope:**
```json
{ "error": "Human readable message", "code": "feature/slug", "field": "optional" }
```
Status codes: `400 / 401 / 403 / 404 / 409 / 429 / 500`.

**Deprecation header (RFC 8594):** a response to a request that used a **deprecated sort alias**
carries `Deprecation: true` (no `Sunset` — the aliases keep working indefinitely; there is no
scheduled removal). Emitted on `GET /entities?sortBy=new` and `GET /comments?sortBy=new|old`. The
canonical replacement is `sortBy=createdAt` (+ `sortDir`). The typed alias/dir surface is exported
from `@agora-server/contract` (`commentSortBySchema`, `sortDirSchema`); the server **coerces** an
unknown `sortBy` to `createdAt` rather than 400-ing (forward-compat).

---

## 2. REST endpoint checklist (grouped by module)

`:projectId` prefix omitted below for brevity — every path is `/v7/:projectId/<path>`.

### auth
| Method | Path | Status |
|---|---|---|
| POST | `/auth/sign-up` (→ `201` session, or `200 { status: "confirmation_required", email }` when email confirmation is enabled) | ✅ |
| POST | `/auth/sign-in` | ✅ |
| POST | `/auth/sign-out` | ✅ |
| POST | `/auth/request-new-access-token` | ✅ |
| POST | `/auth/change-password` | ✅ |
| POST | `/auth/request-password-reset` | ✅ |
| POST | `/auth/reset-password` (body `{ token, newPassword }`; completes a reset — required by the native auth provider) | 🔶 |
| POST | `/auth/verify-email` | ✅ |
| POST | `/auth/send-verification-email` | ✅ |
| POST | `/auth/request-account-deletion` (auth; emails a profile-keyed deletion code — native + Supabase) | ✅ |
| POST | `/auth/confirm-account-deletion` (auth; body `{ code }`; applies `projects.account_deletion_mode` ∈ hard/soft/ban — hard deletes the profile + identity and keeps content authorless, soft/ban deactivate + disable) | ✅ |
| POST | `/auth/verify-external-user` (body `{ userJwt }`; legacy `{ token }` also accepted) | ✅ |

**Native-auth email links (`sign-up` / `request-password-reset` / `send-verification-email`).** These
accept an optional `emailRedirectTo` (the client's app origin, e.g. `https://demo.agora-oss.org`) that
sets the base of the emailed confirm/reset link — so a multi-front-end deploy returns each user to the
site they signed up on. The server validates it against `AUTH_EMAIL_LINK_ALLOWED_ORIGINS` and rejects a
non-allowlisted origin with `400 auth/email-redirect-not-allowed`; when the allowlist is unset the field
is ignored and links use `AUTH_EMAIL_LINK_BASE`. Supabase-backed auth ignores it (it emails its own).

### oauth
Sign-in/link use Supabase as the OAuth broker (code + PKCE). `authorize`/`link` return
`{ authorizationUrl }`; the provider redirects the browser to `callback`, which exchanges the code,
mints Agora tokens, and 302-redirects to `redirectAfterAuth#accessToken=…&refreshToken=…` (or
`?error=…&error_description=…`). PKCE verifier is held in `oauth_states` between authorize→callback.
| Method | Path | Status |
|---|---|---|
| POST | `/oauth/authorize` (body `{ provider, redirectAfterAuth }` → `{ authorizationUrl }`) | ✅ |
| POST | `/oauth/link` (authed; same shape) | ✅ |
| GET | `/oauth/callback` (`?aid=&code=` or `?aid=&error=` → 302 redirect with tokens/error) | ✅ |
| GET | `/oauth/identities` | ✅ |
| DELETE | `/oauth/identities/:id` | ✅ |

### crypto (testing only)
Dev/quick-start only — the client sends its OWN external-auth private key (PKCS8) and the server
signs an RS256 JWT (issuer=projectId, aud="replyke.com", sub=userData.id, claim `userData`) that
`/auth/verify-external-user` then accepts. Returns a bare JWT string.
| Method | Path | Status |
|---|---|---|
| POST | `/crypto/sign-testing-jwt/v2` (body `{ privateKey, userData:{id,…} }` → JWT string) | ✅ |

### projects
| Method | Path | Status |
|---|---|---|
| GET | `/projects/lean` | ✅ |

### entities
| Method | Path | Status |
|---|---|---|
| GET | `/entities` (feed/list — accepts filters §5; `sortBy` also takes `createdAt` (first-class chronological, honors `sortDir`), `decay`/`gravity`/`wilson`/`bayesian`, plus optional `rankParams` JSON scalar, `rankAnchor` (echoed back), `rerank`. `new` is a **deprecated alias** for `createdAt` desc → emits `Deprecation: true` (§1)) | ✅ |
| POST | `/entities` (JSON, or `multipart/form-data` with `images.files`/`files.files` + `images.options` → uploaded files returned in `entity.files`) | ✅ |
| GET | `/entities/:id` | ✅ |
| PATCH | `/entities/:id` | ✅ |
| DELETE | `/entities/:id` | ✅ |
| GET | `/entities/by-foreign-id` (optional `createIfNotFound=true` lazily materializes an **authorless** anchor for external content on first view — SDK `EntityProvider`/`CommentSection`) | ✅ |
| GET | `/entities/by-short-id` | ✅ |
| GET | `/entities/drafts` | ✅ |
| POST/PATCH | `/entities/:id/publish` (SDK `usePublishDraft` uses PATCH) | ✅ |
| GET | `/entities/is-entity-saved` | ✅ |
| GET/POST/DELETE | `/entities/:id/reactions` (GET = paginated reactor list, `useFetchEntityReactions`) | ✅ |
| POST | `/entities/:id/read` (record a member read for receipt tracking; gate: auth → space read access → `space.readReceiptsEnabled + cfg.readReceiptsAllowed`; idempotent upsert; → `{ recorded: true, readAt }`) | ✅ |
| PATCH | `/entities/:id/visibility` | 🔶 Agora ext. Body `{ public: boolean }`. Privileged: operator ‖ project owner/admin ‖ space owner/admin. Ladder: `public:true` requires a community-public entity (400 `entities/not-community-public`); 404-posture for unreadable entities. |

### comments
| Method | Path | Status |
|---|---|---|
| GET | `/comments` (list; `entityId`, `parentId`, pagination; `sortBy` ∈ `createdAt`\|`top`\|`controversial`\|`new`\|`old` + `sortDir` (`asc`\|`desc`, honored for `createdAt`). `new`/`old` are **deprecated aliases** for `createdAt` desc/asc → emit `Deprecation: true` (§1); unknown `sortBy` coerces to `createdAt` desc) | ✅ |
| GET | `/comments/thread` (full nested subtree; `entityId`, `rootId?` → `{ data: Comment[] }` w/ `replies[]`) | ✅ |
| POST | `/comments` | ✅ |
| GET | `/comments/:id` (→ `{ comment }`; `include`=user,parent) | ✅ |
| PATCH | `/comments/:id` | ✅ |
| DELETE | `/comments/:id` | ✅ |
| GET | `/comments/by-foreign-id` (→ `{ comment }`) | ✅ |
| GET/POST/DELETE | `/comments/:id/reactions` (GET = paginated reactor list, `useFetchCommentReactions`) | ✅ |

### users
The `users` router mounts `spaceRepGate("user-direct")` **router-wide** (`.use("*", …)`), so two
optional query params — `spaceReputationId: uuid|"none"|"context"` and
`spaceReputationDescendants: "true"` — are VALIDATED via `validateSpaceReputationParams`/
`resolveDirective` on **every** `/users/*` endpoint: profile read/update, follow, follower/following
lists + counts, suspensions, `/by-username`, `/by-foreign-id`, `/suggestions`, and `/check-username`.
Enrichment (`enrichSpaceReputation`, v7.8.2 #6) then stamps `spaceReputation` on every response that
embeds a full `User` object — that's all of the above **except** `/check-username`, whose
`{available}` response carries no user. The `uuid`
and `"none"` modes are fully implemented: `"none"` aliases the user's global `reputation`; a `<uuid>`
reads the `space_reputation` store for that space (`spaceReputationDescendants=true` rolls up the
space's subtree via a recursive CTE), stamping `spaceReputation` on every full-`User` object in the
response. Space-mode enrichment is **gated by space read-access** (`assertCanReadSpace`) — a caller
who can't read the target space (members-only, not a member) silently gets NO `spaceReputation`
field for it (fail closed), mirroring `GET /spaces/:id/members` visibility; public spaces, the space
owner, active members, and operators/project-admins are unaffected. `"context"` is accepted on
context-class endpoints (see below) but is still **deferred** — it resolves to no enrichment (no
response field) rather than an error. On these user-direct endpoints `"context"` is instead
**rejected**: `400 space-reputation/context-not-allowed`; `spaceReputationDescendants` without an
explicit uuid id → `400 space-reputation/descendants-needs-uuid`.

**Coverage.** The same params + enrichment are wired identically (endpoint-class `"context"`) across
entities, comments (incl. reaction listings), chat, spaces (team/members), search, reports, follows,
and connections — accepted wherever those routers' responses embed a full `User` object. Only the
`users` section above annotates this per-endpoint; the domain tables below don't call it out
row-by-row. Out of scope: events, steward, admin, roles, collections, misc, social,
push-notifications, match, `/db`, auth, storage.
| Method | Path | Status |
|---|---|---|
| GET | `/users/:id` (`spaceReputationId?`/`spaceReputationDescendants?` — validated + enriched, `"context"` rejected) | ✅ |
| PATCH | `/users/:id` (update profile; same params validated + enriched) | ✅ |
| GET | `/users/by-foreign-id` | ✅ |
| GET | `/users/by-username` | ✅ |
| GET | `/users/check-username` | ✅ |
| GET | `/users/suggestions` (`query` optional — username/name ILIKE substring when present, else reputation-ranked top-N; caller excluded; returns a **bare `User[]`**, NOT the standard envelope — matches SDK's `useFetchUserSuggestions`) | ✅ |
| GET | `/users/:id/follow` (follow status; params validated) | ✅ |
| POST | `/users/:id/follow` (params validated) | ✅ |
| DELETE | `/users/:id/follow` (params validated) | ✅ |
| GET | `/users/:id/followers` (params validated + enriched) | ✅ |
| GET | `/users/:id/following` (params validated + enriched) | ✅ |
| GET | `/users/:id/followers-count` (params validated) | ✅ |
| GET | `/users/:id/following-count` (params validated) | ✅ |
| GET | `/users/:id/connections-count` (params validated) | ✅ (also exposed at the `/v7` root `/users/:userId/connections-count` via the connections module) |
| GET | `/users/:id/suspensions` (project-admin; params validated) | ✅ |

### follows
| Method | Path | Status |
|---|---|---|
| DELETE | `/follows/:id` | ✅ |
| GET | `/follows/followers` (`?query=&searchFields=username\|name`, comma-separated) | ✅ |
| GET | `/follows/following` (`?query=&searchFields=username\|name`, comma-separated) | ✅ |
| GET | `/follows/followers-count` | ✅ |
| GET | `/follows/following-count` | ✅ |

`query`/`searchFields` (default both `username`+`name`) apply an ILIKE filter to the resolved page of
followed/follower profiles. **Filtering runs AFTER id-pagination**, not before — `limit`/`page` bound
the underlying follow-edge query, and the text filter is applied to that page's profiles. So
`pagination.totalCount` reflects the **unfiltered** edge count, and a filtered page can return fewer
than `limit` rows even when more matches exist on later pages.

### connections (state machine: none → pending → connected/declined)
> Fully implemented in `routes/connections.ts` (mounted at the `/v7` root, not under `/:projectId` — the
> project is derived from the caller's profile). Response shapes are in `interfaces/models/Connection.ts`;
> connections pagination uses its own envelope (`{ currentPage, totalPages, totalCount, hasNextPage,
> hasPreviousPage, limit }` — see §1/§3). Operations the SDK exposes: send request, accept, decline,
> withdraw, disconnect, list connections (own + `GET /users/:userId/connections`), list pending
> (received/sent), connection status, connection count. Request/accept fan out over `notification:created`
> (types `connection-request` / `connection-accepted`); non-UUID path params are rejected with `400`.
> `GET /connections` and `GET /users/:userId/connections` both accept `?query=&searchFields=username|name`
> (comma-separated) — same ILIKE-on-the-resolved-page behavior as follows' `query`/`searchFields`
> (§follows): the filter runs AFTER pagination, so `totalCount` reflects the unfiltered connection
> count and a filtered page can come back shorter than `limit`.

### spaces
`POST`/`PATCH /spaces` accept an optional `visibility: public|unlisted|private` (default `public`;
migration `0060`), persisted and emitted on every space response. Discovery surfaces now enforce
`visibility`: `GET /spaces`, `POST /search/spaces`, and `GET /spaces/:id/children` exclude
`unlisted`/`private` spaces the caller can't see; `GET /spaces/:id`, `/by-slug`, `/by-short-id`, and
the `/:id/{breadcrumb,members,team,rules}` reads return `404 spaces/not-found` for a hidden `private`
space. `GET /:id/membership/me` applies the same gate with ONE exemption: a caller who already holds a
membership row (`pending`/`rejected`/`banned`) may always read their OWN status (so a pending applicant
can poll their request); a caller with no row still gets the `404`. The exemption is row-scoped — it
unlocks nothing else about the space. `unlisted` remains directly link-shareable (fetchable by
id/slug/short-id, just not listed). Visibility is independent of content-read access
(`readingPermission`). A "viewer" who sees a private space = owner ∨ active member ∨ project-admin.
`GET /spaces/check-slug` is intentionally not visibility-gated.
Since the auth wall, `readingPermission: "anyone"` means *any authenticated user* — no space
content is reachable anonymously.
| Method | Path | Status |
|---|---|---|
| GET | `/spaces` (list; `parentSpaceId` (absent → root spaces only), `searchAny` (ILIKE across name/slug/description), `searchName`/`searchSlug`/`searchDescription` (field-specific ILIKE, combine with AND), `sortBy` ∈ `newest`\|`members`\|`alphabetical` (default `newest`; invalid value → `400 spaces/invalid-filter`), `memberOf=true` (restrict to spaces the caller is an ACTIVE member of; literal `"true"` only), `include=files` (attaches each space's `files[]`), pagination) | ✅ |
| POST | `/spaces` (`visibility?` — see above) | ✅ |
| GET | `/spaces/:id` | ✅ |
| PATCH | `/spaces/:id` (`visibility?` — see above; a new `postingPermission` applies to the space's chat at once) | ✅ |
| DELETE | `/spaces/:id` (the owner; soft. Also closes the space's chat to everyone, who get `conversation:deleted`: from then on it answers as a deleted chat does, to project admins too; its messages are kept) | ✅ |
| GET | `/spaces/by-short-id?shortId=` | ✅ |
| GET | `/spaces/by-slug?slug=` | ✅ |
| GET | `/spaces/check-slug?slug=` | ✅ |
| GET | `/spaces/user-spaces` | ✅ |
| GET | `/spaces/mutual/:userId` (spaces where both caller + `:userId` are active members; `useFetchMutualSpaces`. Static `mutual` segment declared above `/:id`) | ✅ |
| GET | `/spaces/:id/breadcrumb` | ✅ |
| GET | `/spaces/:id/children?page=&limit=` | ✅ |
| POST | `/spaces/:id/join` | ✅ |
| DELETE | `/spaces/:id/leave` | ✅ — also ends the caller's place in the space's chat (`member:left`), as removal and a ban do. A `banned` row is kept |
| GET | `/spaces/:id/members?…` | ✅ — `status`/`role` filters. Non-moderators read **active** members only; `status=pending\|rejected\|banned` (and those rows in the unfiltered list) are for the owner, active admins/moderators and project admins — otherwise `403 spaces/insufficient-role`. Unknown `status`/`role` → `400 spaces/invalid-status` / `spaces/invalid-role`. |
| — | *`:id` after `/members/` on the six routes below may be the **membership id** or the member's **user id** (membership id of that space wins; non-UUID → `404 spaces/member-not-found`).* | |
| DELETE | `/spaces/:id/members/:id` | ✅ — caller must outrank the target (`403 spaces/insufficient-role`; owner `403 spaces/cannot-remove-owner`; self allowed = leave). Never deletes a `banned` row: `409 spaces/member-banned` (use `…/unban`) |
| PATCH | `/spaces/:id/members/:id/role` | ✅ |
| PATCH | `/spaces/:id/members/:id/approve` | ✅ — only a `pending` row; otherwise `409 spaces/request-not-pending`. `joinedAt` becomes now |
| PATCH | `/spaces/:id/members/:id/decline` | ✅ — only a `pending` row; otherwise `409 spaces/request-not-pending` |
| PATCH | `/spaces/:id/members/:id/ban` | ✅ — row → `banned` (created if absent), role reset to `member`. Caller must outrank the target (owner/project admin > admin > moderator > member): `403 spaces/insufficient-role`; owner unbannable `403 spaces/cannot-ban-owner`; self `400 spaces/cannot-ban-self`. `{ message, membership: { id, status } }` |
| PATCH | `/spaces/:id/members/:id/unban` | ✅ — only a `banned` row; otherwise `409 spaces/member-not-banned`. `joinedAt` becomes now |
| GET | `/spaces/:id/membership/me` | ✅ |
| GET | `/spaces/:id/conversation` (get-or-create the space's one conversation, joining the caller → `Conversation` with `currentMember` + `memberCount`; `201` for the request that created it, else `200`. Owner or **active** space member only: `403 chat/space-not-member`; a missing, deleted or hidden private space is `404 spaces/not-found`) | ✅ |
| GET | `/spaces/:id/team` | ✅ |
| GET/PATCH | `/spaces/:id/digest-config` | ✅ |
| GET | `/spaces/:id/rules` | ✅ |
| POST | `/spaces/:id/rules` | ✅ |
| GET | `/spaces/:id/rules/:id` | ✅ |
| PATCH | `/spaces/:id/rules/:id` | ✅ |
| DELETE | `/spaces/:id/rules/:id` | ✅ |
| PATCH | `/spaces/:id/rules/reorder` | ✅ |
| PATCH | `/spaces/:id/entities/:id/moderation` | ✅ |
| PATCH | `/spaces/:id/comments/:id/moderation` | ✅ |
| PATCH | `/spaces/:id/reports/entity/:id` (`:id` is the **entity's** id; closes its reports in this space) | 🔶 — the SDK's `useHandleSpaceEntityReport` sends the **report's** id and a body of actions here: it gets `{ success: true }` and nothing happens |
| PATCH | `/spaces/:id/reports/comment/:id` (`:id` is the **comment's** id) | 🔶 — the same mismatch with `useHandleSpaceCommentReport` |
| PATCH | `/spaces/:id/chat/reports/:reportId` (body `{ actions: ("remove-message"\|"ban-user"\|"dismiss")[], messageId?, userId?, actingUserId?, summary?, reason? }` → `{ message, code: "report/handled" }`) | ✅ — owner, active admins/moderators and project admins. The message and the person banned come from the report; a `messageId` / `userId` that disagrees is `400 reports/target-mismatch` / `reports/user-not-author`, an `actingUserId` that isn't the caller `403 reports/acting-user-mismatch`. `dismiss` stands alone. All or nothing: a refused ban (same rules and codes as `…/ban`) changes nothing. `reason` becomes the message's `moderationReason`, `summary` the report's `actionTaken`. `404 chat/message-not-found` for `remove-message` when the message is gone, and `409 reports/already-handled` when dismissing a report already actioned; both leave the report as it was. Emits `message:removed`. A report in another space, or about the caller's own message, is `404 reports/not-found` |

### events
Community events with RSVPs, invites, and co-hosts (Agora extension, SDK-derived — not yet
round-tripped against the live SDK, hence 🔶). Visibility is `public | members | invite`
(`members` = space members when `spaceId` is set, else any authed user); the list shows public events
plus the caller's own visible set, single GET enforces the per-row gate (`403 events/not-visible`).
Both the list and single GET also apply the **space-read** gate — an event in a members-reading space
is hidden/`403`s a caller who can't read that space (list ↔ single-GET stay consistent, fail-closed).
RSVP set/withdraw and the guest-list read require the same view access (`403 events/not-visible`).
Removed events are hidden from non-admins. An unknown enum filter (`?type`/`?status`, and RSVP
`?status`) returns `400 events/invalid-filter`. **Manage** (PATCH/DELETE/cancel/invites/hosts) is gated
to a host or project-admin (`403 events/not-host`). RSVP gates: `400 events/rsvp-closed` (cancelled or
past), `events/maybe-not-allowed`, `events/capacity-full` (capacity is enforced atomically under a row
lock). Removing the last host is rejected (`400 events/last-host`); a hidden guest list 403s non-hosts
(`events/guest-list-hidden`).
`POST /events` accepts JSON or `multipart/form-data` (`cover` + `gallery` images → the image pipeline).
| Method | Path | Status |
|---|---|---|
| POST | `/events` (create; JSON or `multipart/form-data` with `cover`/`gallery`; creator auto-added as host) | 🔶 |
| GET | `/events` (list; `page/limit/sortBy(startTime\|going)/sortDir/timeWindow(upcoming\|past\|ongoing)/spaceId/hostId/type/status/startsAfter/startsBefore/locationFilters[latitude\|longitude\|radius]` km) | 🔶 |
| GET | `/events/:eventId` (`?include=user,userRsvp`) | 🔶 |
| PATCH | `/events/:eventId` (host/admin; `removeImageIds` drops gallery files) | 🔶 |
| DELETE | `/events/:eventId` (host/admin; soft-delete) | 🔶 |
| POST | `/events/:eventId/cancel` (host/admin; sets `status=cancelled`) | 🔶 |
| POST | `/events/:eventId/rsvp` (`{ status: going\|maybe\|not_going }`; upsert) | 🔶 |
| DELETE | `/events/:eventId/rsvp` (withdraw own RSVP) | 🔶 |
| GET | `/events/:eventId/rsvps` (`?status=`, `?include=user`; host/admin or `guestListVisible`) | 🔶 |
| POST | `/events/:eventId/invites` (host/admin; `{ userId }`; idempotent) | 🔶 |
| DELETE | `/events/:eventId/invites` (host/admin; `{ userId }`; also drops that user's RSVP) | 🔶 |
| GET | `/events/:eventId/invites` (host/admin only; `?include=user`) | 🔶 |
| POST | `/events/:eventId/hosts` (host/admin; `{ userId }`; idempotent) | 🔶 |
| DELETE | `/events/:eventId/hosts` (host/admin; `{ userId }`; `400 events/last-host`) | 🔶 |

### chat (REST side — realtime is §4)
| Method | Path | Status |
|---|---|---|
| GET | `/chat/conversations` (`limit` (default 20, max 100), `types` csv, `cursor` / `cursorCreatedAt`; newest activity first → `{ conversations: ConversationPreview[], hasMore }`) | ✅ |
| POST | `/chat/conversations` (`{ type?, name?, description?, spaceId?, memberIds?, postingPermission? }`; `type`: `group` only; `"space"` is a `400`, a space's conversation comes from `GET /spaces/:id/conversation`. The SDK's `metadata` is dropped. → `201` with the creator's `ConversationPreview`, what `/preview` would answer them) | ✅ |
| POST | `/chat/conversations/direct` (get-or-create, a deleted one not counting; two people opening it at once get the same one → `Conversation` with `memberCount` + `currentMember`) | ✅ |
| GET | `/chat/conversations/:id` (→ `Conversation` with `memberCount` + `currentMember`) | ✅ |
| GET | `/chat/conversations/:id/preview` (`ConversationPreview`, as in the list; `unreadCount` follows the unread rule below) | ✅ |
| GET | `/chat/conversations/unread-count` (authoritative badge source → `{ totalUnread, unreadConversationCount }` aggregated across all member conversations; declared above `/:id` so the static segment wins) | ✅ |
| PATCH | `/chat/conversations/:id` (`{ name?, description? }`; the SDK's `postingPermission` and `avatarFileId` are dropped, and a `400` on their own. `403 chat/not-admin` unless admins; in a space's chat, the space's owner or admins → `Conversation` with `memberCount` + `currentMember`) | ✅ |
| DELETE | `/chat/conversations/:id` (admins or the creator; in a space's chat, only the space's owner or admins: `403 chat/not-admin`. Always soft, whatever `CONTENT_DELETE_MODE` says: everything in it is kept for moderation review, its files at new addresses, it answers `404 chat/conversation-not-found` to everyone from then on, as an unknown id does, and nothing restores it. Opening the space's chat, or `/direct` with the same person, then starts a new one → `{ success: true }`) | ✅ |
| DELETE | `/chat/conversations/:id/leave` (→ `{ success: true }`; someone still in the space is back in its chat when they open it) | ✅ |
| POST | `/chat/conversations/:id/read` (body `{ messageId? }`: the read position moves to that message's `createdAt`, never backwards; with an empty body, to now; a body that is not JSON is `400 chat/invalid-body`. `404 chat/message-not-found` unless the message is in this conversation → `{ success: true }`) | ✅ |
| POST | `/chat/conversations/:id/mute` (self only; body `{ duration: "8h"\|"24h"\|"1w"\|"forever"\|null }`, `null` clears the mute → `{ currentMember }` carrying the caller's own `mutedUntil`/`mutedForever`) | 🔶 |
| GET | `/chat/conversations/:id/members` (→ `{ data: ConversationMember[] }` with `user`; everyone with access, `limit` is ignored) | ✅ |
| POST | `/chat/conversations/:id/members` (in a space's chat the person must already be in the space: `403 chat/space-not-member`; `role` is ignored there. Elsewhere the person added gets `conversation:created`) | ✅ |
| DELETE | `/chat/conversations/:id/members/:userId` (admins → `{ success: true }`) | ✅ |
| PATCH | `/chat/conversations/:id/members/:userId/role` (admins; `{ role }` → `ConversationMember` **without** `user`; `400 chat/space-role` in a space's chat: roles there are the space's) | ✅ |
| GET | `/chat/conversations/:id/messages` (query: `limit`, `sort`, `parentId`, `before` ISO cursor, **`after` ISO cursor** — reconnect catch-up: `created_at > after` ms-truncated, ascending; `400 chat/invalid-after` on a malformed timestamp. `limit` defaults to 20, max 100. Files always come; the SDK's `include` and `filters[hasReplies]` are ignored. A message removed by a moderator is left out for everyone but project admins, who get it without `files`) → `{ messages, hasMore, oldestCreatedAt, newestCreatedAt }`, both cursors null on an empty page | ✅ |
| POST | `/chat/conversations/:id/messages` (`403 chat/posting-restricted` when the posting rule below refuses. JSON, or `multipart/form-data` with `files` → uploaded files returned in `message.files`; both held to the same field rules. `parentMessageId` / `quotedMessageId` may be null, otherwise must name a message of this conversation the caller can see and its author has not deleted, and a parent must not itself be a reply (threads are one level deep): `400 chat/invalid-parent` / `chat/invalid-quote`) → the full `ChatMessage` | ✅ |
| PATCH | `/chat/conversations/:id/messages/:id` (author only → the full `ChatMessage`; `400 chat/message-deleted` / `chat/message-removed`, and `chat/empty-message` when no content, gif or file would be left) | ✅ |
| DELETE | `/chat/conversations/:id/messages/:id` (author only: `403 chat/not-author`. Always soft, whatever `CONTENT_DELETE_MODE` says: the row and words are kept for moderation review, the files move to an address nobody is told, and every read and event shows `content`/`gif` null, `mentions` `[]`, `metadata` `{}` and no `files`. → `{ success: true }`, also when it was deleted already, which emits nothing) | ✅ |
| POST | `/chat/conversations/:id/messages/:id/reactions` (toggle; body `{ emoji }`, adding takes exactly one visible character of at most 10 code points: `400 chat/invalid-emoji`; an older, longer one can still be taken back. → `{ reactionCounts, userReactions, delta: 1\|-1 }`, `userReactions` being the caller's full set after it. `404 chat/message-not-found` unless the message is in this conversation, and when adding to a deleted one; one's own reaction there can be taken back) | ✅ |
| POST | `/chat/conversations/:id/messages/:id/report` | 🔶 — older clients (the SDK uses `POST /reports`); same rules, answers `201 { success: true }` |
| GET | `/chat/spaces/:id/conversation` (older clients; the same handler as `GET /spaces/:id/conversation`, which the SDK calls) | 🔶 |

**Access.** Every `/chat/conversations/:id*` route needs an active conversation membership
(`403 chat/not-a-member`). A `type: "space"` conversation also needs the space to exist and the caller to
own it or be an **active** member of it, checked on every request, so leaving, removal or a ban ends
access at once. A deleted conversation, and the chat of a deleted space, answer everyone as a missing one
does (`404 chat/conversation-not-found`). `role` in a space's chat is derived from the space (owner or admin →
`admin`, everyone else → `member`), never stored state. The inbox, unread count, roster, `memberCount`,
live events, push and message search follow the same rule (`lib/conversation-access.ts`).

**Who may post.** In a space's chat, whoever may post in the space, decided when they post: any active member,
or with `postingPermission: "admins"` the owner, admins **and moderators** (the space's
`permissions.canPost`; the chat's `currentMember.role` cannot say "moderator"). The conversation's
`postingPermission` shows the space's rule and cannot differ from it. In a group with
`postingPermission: "admins"`, only its admins.

**Unread.** `unreadCount` and `/unread-count` count the same messages: someone else's, not deleted, not
removed by a moderator, newer than the caller's `lastReadAt`, and top-level: a thread reply is never unread,
nor a preview's `lastMessage`. A deleted `lastMessage` keeps its place, blanked; a removed one gives way to the
one before it.

`/mute` persists `mutedUntil`/`mutedForever` on the caller's own `ConversationMember` row, and only the
caller is ever answered them (their own row in the roster and `currentMember`; no event or webhook). On a
successful `POST /chat/conversations/:id/messages`, `dispatchChatMessagePush` (`lib/push/index.ts`)
fans out a `message` push to every other conversation member with access, suppressed per-recipient by
`/mute` and by the recipient's global chat-push opt-out (`push_notification_preferences`) — the only
two gates. The payload is PII-free (generic copy, `data.type = "message"`) and this is a no-op when no
push provider is configured; no `app_notifications` inbox row is written for chat messages.

### collections
| Method | Path | Status |
|---|---|---|
| GET | `/collections/root` | ✅ |
| GET | `/collections/:id` | ✅ |
| PATCH | `/collections/:id` (rename/reparent; `useUpdateCollectionMutation`) | ✅ |
| DELETE | `/collections/:id` (delete; sub-collections + entities cascade; `useDeleteCollectionMutation`) | ✅ |
| GET/POST | `/collections/:id/sub-collections` | ✅ |
| GET/POST | `/collections/:id/entities` | ✅ |
| DELETE | `/collections/:id/entities/:id` | ✅ |

### db (custom tables)
| Method | Path | Status |
|---|---|---|
| GET | `/db/:tableName` (list; `page/limit/sortBy/sortDir/filters/includeDeleted`; per-row ownership; `useFetchTableRowsQuery`) | ✅ |
| POST | `/db/:tableName` (create row `{ data }` → `{ row }`) | ✅ |
| PATCH | `/db/:tableName/:rowId` (replace `data` → `{ row }`) | ✅ |
| DELETE | `/db/:tableName/:rowId` (soft-delete; `?force=true` hard-deletes → `{ deleted, soft }`) | ✅ |
| POST | `/db/:tableName/:rowId/restore` (→ `{ row }`) | ✅ |

### app-notifications
| Method | Path | Status |
|---|---|---|
| GET | `/app-notifications` | ✅ |
| GET | `/app-notifications/count` | ✅ |
| PATCH | `/app-notifications/:id/mark-as-read` | ✅ |
| POST/PATCH | `/app-notifications/mark-all-as-read` (SDK uses PATCH → `{ success, markedAsRead }`) | ✅ |

### push-notifications (Agora extension — Web Push / FCM / APNs device registry)
Device registration for push delivery of in-app notifications (Agora addition, not an SDK hook). The
dispatch layer mirrors the **push-worthy allowlist** into a background send whenever an in-app
notification is written — reactions, reaction-milestones, and **all steward events** are suppressed
(in-app only). Web Push (VAPID) is fully wired; FCM HTTP v1 + APNs HTTP/2 are credential-gated
(per-project `project_integrations`, env fallback). The device body is the
`PushDevice` identifier union (native `{platform:ios|android, token}` or web
`{platform:web, subscription:{endpoint, keys:{p256dh, auth}}}`); registration is an idempotent upsert
(native keyed on `(project,user,platform,token)`, web on `(project,user,endpoint)`).
| Method | Path | Status |
|---|---|---|
| POST | `/push-notifications/devices` (auth; register/upsert a device → `204`) | ✅ |
| DELETE | `/push-notifications/devices` (auth; deregister; body identifies the device → `204`) | ✅ |
| POST | `/push-notifications/devices/deregister` (auth; proxy-safe fallback for gateways that strip DELETE bodies → `204`) | ✅ |
| GET | `/push-notifications/vapid-public-key` (**unauthenticated**, rate-limited — fetched pre-sign-in → `{ publicKey: string \| null }`) | ✅ |
| GET | `/push-notifications/preferences` (auth; own row → `{ disabledTypes: PushEventType[] }`, `[]` if unset) | 🔶 |
| PUT | `/push-notifications/preferences` (auth; full-replace upsert, body `{ disabledTypes }`; an unknown `PushEventType` → `400`) | 🔶 |

`disabledTypes` is a per-user **opt-OUT** set over the 20-value `PushEventType` enum (migration
`0060`; see MODELS.md). `dispatchNotificationPush` skips any type in the caller's set before fanning
out to devices.

### match (Agora extension — request contract only, engine deferred)
| Method | Path | Status |
|---|---|---|
| POST | `/match/users` (auth; body `{ mode: passive\|directed, query?, limit?, spaceId?, includeChildSpaces?, includeSampleContent?, excludeSelf? }` — `directed` mode requires a non-empty `query`, else `400`) → `{ results: [] }` | 🔶 |

**Stub.** `useMatchUsers` gets a validated request contract and a clean empty-results response so it
settles without erroring, but the actual facet/embedding matching engine is unimplemented — `results`
is unconditionally `[]`. The real engine is a separate future spec.

### reports
| Method | Path | Status |
|---|---|---|
| POST | `/reports` (`{ targetType: "entity"\|"comment"\|"message", targetId, reason, details?, spaceId? }` → `201` with the single report). `spaceId` counts only for an entity or comment, and the SDK sends none: its reports on those reach project admins, not the space's moderators | ✅ |
| GET | `/reports/moderated?spaceId=&targetType=&targetId=&status=&sortBy=new\|old&page=&limit=` | ✅ |
| GET | `/reports/:id/files/:fileId` (the bytes of a reported chat message's file) | 🔶 (Agora extension) |
| GET | `/reports/pending` | 🔶 (admin app) |
| GET | `/reports/resolved` | 🔶 (admin app) |
| PATCH | `/reports/:id/resolve` (project admins; `{ action: "removed"\|"approved"\|"dismiss", reason? }` → `{ success: true }`) | 🔶 (admin app) |

> **Reporting a chat message.** The space comes from the message's conversation (a `spaceId` in the body
> is ignored; a direct or group message has none). The reporter must be able to see the message:
> `403 chat/not-a-member` without access to the conversation, `404 chat/message-not-found` when it is
> removed or not there, `400 reports/self-report` for their own. A message its author deleted can be reported
> by someone who was in the chat before the delete, and is `404` to anyone who came later (or came back to
> the space, was approved or was unbanned later); the answer never has its words. Someone whose report on it is
> still open gets that report back with `200` instead of a second one.
>
> **`GET /reports/moderated`** answers the SDK's `Report` (`docs/MODELS.md`): one item per target with
> everyone who reported it, open and handled alike unless `status` is given. A `spaceId` the caller
> doesn't moderate is `403 reports/forbidden`. Direct and group messages' reports are not in it. `targetId` is
> an Agora extension. A report keeps the message's `content` and `gif` as they were when it was filed, so an
> edit, a delete or a deleted chat doesn't lose them. This list is the **only** read that serves them, or a
> chat message's content after its author deleted it.
>
> **`GET /reports/:id/files/:fileId`** streams one of an item's `files`, also when the message was deleted or removed, or
> its chat or space was deleted, and also once the report is handled. `:id` is any report on the message (`userReports[].id`).
> For exactly those `/reports/moderated` shows the report to, except a settings-read-only login (`OPERATOR_RO_EMAILS`), whose
> items have `files: []` and a `target` without `files`; everyone else, a wrong id and a file storage has lost get
> `404 reports/file-not-found`. `503 reports/file-unavailable` when storage fails or this
> process is reading 12 already, `429 reports/too-many-files-open` when the caller is reading 3; both with `Retry-After`. A read is
> cut off after 5 minutes. No range requests. Always `attachment` and `no-store`;
> HTML, SVG, XML and scripts come as `application/octet-stream`. Images come in the original size only. No answer has an
> address of a deleted or removed message's file.
>
> **Nobody sees a report about their own chat message**, or a steward case opened from one, whatever their
> role: it names the reporter.
>
> **`PATCH /reports/:id/resolve`** on a chat message: `removed` removes it, `approved` and `dismiss` both keep
> it and dismiss the report (neither restores a removed message; no route does). A report filed before its whole
> chat was deleted is listed and handled as before; a new one on a message there is `404 chat/message-not-found`. All its open reports close
> together, as they do when a steward escalates a case about the message. `removed` on a message that is gone is
> `404 chat/message-not-found` and leaves the report open, as on the space route.
> Dismissing a report already actioned is `409 reports/already-handled`, here and on the space route.

> All three lists are **role-scoped** (`/pending` and `/resolved` are Agora admin extensions, one row per
> report): a deployment **operator** (env `OPERATOR_USER_IDS`/`OPERATOR_EMAILS`, surfaced as
> `AuthUser.isOperator` / the JWT `operator` claim) **or a project owner/admin** (`project_roles`
> grant, surfaced as `AuthUser.isProjectOwner`/`isProjectAdmin` / the JWT `powner`/`padmin` claims)
> sees every report in the project; any other user sees only reports filed against spaces they own or
> moderate. `PATCH /reports/:id/resolve` is likewise project-admin-gated. The lists paginate
> `{ data, pagination }`.

### search
All search endpoints sit behind the auth wall (anonymous → `401`) like every other project-scoped route.
All search endpoints are **POST** with a JSON body `{ query, limit?, ... }` and return a **bare
array** of `{ similarity, record }` results (NOT a `{ data, pagination }` envelope) — confirmed
against the SDK's `useSearchContent`/`useAskContent`/`useSearchSpaces`/`useSearchUsers`.
| Method | Path | Status |
|---|---|---|
| POST | `/search/content` (semantic across entity/comment/message/**event**; Voyage→`match_content` pgvector; honors `sourceTypes`, `spaceId`, `includeChildSpaces?`) → `ContentSearchResult[]` | ✅ |
| POST | `/search/ask` (RAG; SSE stream `token`→`sources`→`done`/`error`; honors the same `spaceId`/`includeChildSpaces?`) | ✅ |
| POST | `/search/spaces` (ILIKE) → `SpaceSearchResult[]` | ✅ |
| POST | `/search/users` (ILIKE) → `UserSearchResult[]` | ✅ |

`includeChildSpaces?: boolean` (with a `spaceId`) resolves `{self ∪ descendants}` via a recursive CTE
(`lib/space-tree.ts` `resolveSpaceSubtree`, migration `0063` — `match_content` gained `p_space_ids`)
and scopes the search to that set instead of the single space.

`sourceTypes` ∈ `entity` | `comment` | `message` | `event`. **Events are included by default** when
`sourceTypes` is omitted (migration `0066`) — a client that switches on `record.sourceType` must
handle `"event"` or pass an explicit `sourceTypes` to exclude it. Indexed text is the event's title,
description, venue name and address. Event visibility (`public|members|invite`, on top of the
space-read gate) is enforced *inside* `match_content` via `can_view_event()`, so search never
enumerates more than `GET /events` lists.

### storage
| Method | Path | Status |
|---|---|---|
| POST | `/storage` (here and on `/storage/images`, a `chatMessageId` must be the caller's own message in a conversation they have access to: `403 storage/message-not-yours`; and with one, no `entityId`, `commentId` or `spaceId`: `400 storage/one-attachment`) | ✅ |
| POST | `/storage/images` (UploadImageOptions: mode exact-dimensions/aspect-ratio-width\|height/original-aspect/multi-aspect-ratio + format/quality/stripExif/fit/pathParts → `{ fileId, original, variants, metadata }`) | ✅ |

### utils
| Method | Path | Status |
|---|---|---|
| GET | `/utils/get-metadata` (URL/OG metadata fetch) | ✅ |

### public (Agora extension — anonymous internet-public reads)
Mounted at `/v7/:projectId/public/*` — the only project-scoped prefix on the auth-wall allowlist
besides `/auth/`. GET-only, anonymous, CORS `*`. Every route independently re-derives
`entity.public AND space-is-public` (live, fail-closed) and returns `404 entities/not-found`
otherwise — never 403. **Full guide: `docs/PUBLIC-API.md`** (ladder, publishing authority, gate,
redaction, CORS/caching, limitations).

**Caching.** Success responses carry `Cache-Control: public, max-age=0, s-maxage=300,
must-revalidate` and an `ETag`; a matching `If-None-Match` gets a `304` (which keeps its
`Cache-Control` and `Access-Control-Allow-Origin: *`, so cross-origin revalidation works). Browsers
therefore revalidate on every read while shared caches may serve a stored copy for up to 300s —
consequently a takedown propagates to the edge within that window, not instantly. Unlike the rest
of the API this prefix sets **no `Vary: Origin`** (its ACAO is unconditionally `*`, so varying by
origin would only fragment shared caches). Error responses on every surface are `no-store`.

| Method | Path | Notes |
|---|---|---|
| GET | `/public/entities/:id` | shaped Entity; `?include=user,files`. `?include=user` is PII-redacted: `birthdate`/`metadata` always come back `null`/`{}` on this anonymous surface (username/name/avatar/bio unaffected) |
| GET | `/public/entities/by-foreign-id` | same shaped Entity, addressed by the host app's key; `?foreignId=` (required, missing → `400 entities/missing-foreign-id`) `&include=user,files`. **No `createIfNotFound`** — unlike the walled twin, this surface never creates a row |
| GET | `/public/entities/:id/comments` | one-level list, `{ data, pagination }`; `?parentId=&page=&limit=&sortBy=&sortDir=`. A malformed `parentId` 404s (never 500s) |
| GET | `/public/entities/:id/comments/thread` | nested subtree `{ data }`; `?rootId=&limit=&offset=`. `?parentId=` is accepted as an alias for `rootId` (mirrors the walled `/comments/thread`); a malformed/garbage value is treated as absent (serves the whole thread) rather than 500ing |

### social (member-facing garden; Agora extension, not an SDK hook)
Member-facing social-graph surfaces. All routes require an authenticated member JWT and are
config-gated (`graphEnabled` + surface-specific flag in `social_config`; `400 social/<surface>-disabled`)
and infra-gated (`NEO4J_URI` set; `503 social/graph-unavailable`).
| Method | Path | Status |
|---|---|---|
| GET | `/social/weather` (→ `SocialWeather { band, value, trend, cachedAt }`) | ✅ |
| GET | `/social/neighborhood` (own ties only; `?includeInteractions=` overrides `social_config.neighborhoodIncludeInteractions` (default false — adds interaction-only ties); `?includeCoParticipates=` (default false — adds CO_PARTICIPATES co-commenter ties at floor brightness, 0 warmth/friction); response echoes `includesInteractions` + `includesCoParticipates`) | ✅ |
| GET | `/social/constellation` (k-anonymized cluster blobs; seasonally cron-materialized. **Adaptive k-floor:** `social_config.constellationKFloor` = `null` (default) → resolved per project size at materialization by `adaptiveConstellationFloor` (2 for `<50` members, 3 `<100`, 4 `<500`, 5 `≥500`); an integer override is raised to ≥2 and capped at 1000. Hard anonymity floor **2** — a blob always represents ≥2 people. Clusters below the floor are suppressed) | ✅ |
| GET | `/social/transparency` (active tier + enabled flags; readable by members) | ✅ |
| GET | `/settings/social` (project-admin; resolved `social_config`) | ✅ |
| PATCH | `/settings/social` (project-admin; deep-merge `social_config`; cache-invalidated) | ✅ |
| GET | `/settings/security` (project admin and not settings-read-only, else `403 security/ledger-denied`; Agora extension: effective security-detection config `{ rules, publicMailDomains, countExternalSignups, alertCooldownMinutes, alert: { format, configured, host, secretSet, tokenSet } }`. The alert URL, secret and token are write-only) | ✅ |
| PATCH | `/settings/security` (project **owner**, not settings-read-only; deep-partial merge into `security_config`, unknown keys refused; `alert.url`/`secret`/`token` = `null` clears; setting `alert.url` to another origin (scheme, host or port) than the stored one, or when none is stored, drops the stored `secret` and `token` unless the same request supplies them; control characters are refused in all three; `generic` with a URL needs a secret. `400 security/invalid-config` with `field`, `400 security/alert-target-refused` for a non-http(s), credential-bearing, unresolvable or private address (private allowed only by `SECURITY_ALERT_ALLOW_PRIVATE_TARGETS`); returns the same view as `GET`) | ✅ |
| POST | `/admin/social/constellation/recompute` (**project-admin**; forces a synchronous GDS Louvain re-materialization on demand — the config-companion to `PATCH /settings/social`, so whoever can set the k-floor can recompute. Config gate `400 social/constellation-disabled`, infra gate `503 social/graph-unavailable`; → `{ recomputed, constellation }`) | ✅ |

### webhooks (project-admin; server-side admin surface, not an SDK hook)
Replyke-style project webhooks: synchronous `validate` events (host may veto a write → 403) +
fire-and-forget `*.complete` broadcasts. HMAC `X-Signature`/`X-Timestamp` (+ `X-Response-Signature`
on validate replies). Covered events: entity/comment/space/message/user `.created`/`.updated` +
`notification.created`. Config below is admin-gated (profile role `admin`).
| Method | Path | Status |
|---|---|---|
| GET | `/webhooks/config` (→ `{ url, events, hasSecret }`; secret never returned) | ✅ |
| PATCH | `/webhooks/config` (set `url`/`secret`/`events`; cache-invalidated) | ✅ |
| GET | `/settings/feed` (project-admin; resolved feed ranking config, re-rank secret redacted) | ✅ |
| PATCH | `/settings/feed` (project-admin; deep-merge `feed_config`; cache-invalidated) | ✅ |
| POST | `/webhooks/test` (signed test ping → `{ configured, ok, status? }`) | ✅ |

Settings saves (`PATCH /settings/feed|moderator|steward|social`, `PATCH /webhooks/config`,
`PATCH /admin/social/read-receipts/spaces/:spaceId`) and role changes (`POST /roles`,
`DELETE /roles/:userId/:role`, `POST /steward/stewards`, `DELETE /steward/stewards/:userId`) return
`403 settings/read-only` for a settings-read-only principal (`OPERATOR_RO_EMAILS`). Reads remain available
except the security ledger, detection flags and `/settings/security`, read or saved (`403 security/ledger-denied`, see
*admin/security* below), as do
`POST /webhooks/test` and `POST /admin/social/constellation/recompute`.

### roles (per-project role grants; server-side admin surface, not an SDK hook)
Per-project role management (`owner | admin | steward`), the within-project tier between member and
the deployment platform-operator. Grants live in `project_roles` and are folded into the access JWT
at mint/refresh (`powner`/`padmin` claims; steward via the existing `steward` claim) — effective on
the grantee's next token refresh. **Viewing** is project-admin-gated (`requireProjectAdmin`); **mutating**
is project-owner-gated (`requireProjectOwner`, which a platform operator also satisfies) and refused to
settings-read-only principals (`403 settings/read-only`). The last
`owner` of a project cannot be revoked (`400 roles/last-owner`).
| Method | Path | Status |
|---|---|---|
| GET | `/roles` (project-admin; grantees grouped `{ roles: { owner[], admin[], steward[] } }`) | 🔶 |
| POST | `/roles` (project-owner; `{ userId, role }` → idempotent grant; `404 roles/user-not-found` off-project) | 🔶 |
| DELETE | `/roles/:userId/:role` (project-owner; revoke; `400 roles/last-owner` / `roles/invalid-role`) | 🔶 |

### admin/social — read receipts (operator + corporate tier)
Live per-space read-receipt coverage and per-space opt-in toggle. All routes require a deployment
operator JWT; `400 social/read-receipts-disabled` if the project's `readReceiptsAllowed` flag is off
(community tier).
| Method | Path | Status |
|---|---|---|
| GET | `/admin/social/read-receipts` (operator; live coverage → `SocialReadReceipts { spaces: ReceiptSpace[], asOf }`) | ✅ |
| PATCH | `/admin/social/read-receipts/spaces/:spaceId` (operator; `{ enabled: boolean }` → `{ spaceId, readReceiptsEnabled }`) | ✅ |

### admin/security — signal ledger, detection flags and alerts (Agora extension; project-admin, not an SDK hook)
Reads of the security events and hourly request counters Agora records (what is stored, for how
long, and its limits: [`SECURITY.md`](SECURITY.md#-what-agora-records-about-requests)), and the flags the
[detection rules](SECURITY.md#-security-detection-and-alerts) raise from them, which can be dismissed and annotated. Responses carry IP
addresses and attempted sign-in emails: never relay them to a member-facing surface. `userAgent` and
`identifier` are client-supplied text, so escape them when rendering.
| Method | Path | Status |
|---|---|---|
| GET | `/admin/security/events` (project-admin; newest first → `{ data: SecurityEvent[], pagination }`) | ✅ |
| GET | `/admin/security/activity` (project-admin; newest hour first → `{ data: SecurityActivity[], pagination }`) | ✅ |
| GET | `/admin/security/flags` (project-admin; most recently seen first → `{ data: SecurityFlag[], pagination }`) | ✅ |
| GET | `/admin/security/flags/:id` (project-admin; → `SecurityFlag`) | ✅ |
| POST | `/admin/security/flags/:id/dismiss` (project-admin; `{ note? }`; open flags only → `SecurityFlag`) | ✅ |
| PATCH | `/admin/security/flags/:id` (project-admin; `{ note: string \| null }`, any status → `SecurityFlag`) | ✅ |
| GET | `/admin/security/status` (project-admin; → `SecurityDetectorStatus`) | ✅ |
| POST | `/admin/security/alerts/test` (project **owner**, not settings-read-only; no body; sends a marked sample to the saved alert target → `{ status: "sent" \| "not-configured" }` or `{ status: "failed", reason }`, all `200`; one per project per 10 s unless `not-configured`, else `429 security/alert-test-too-soon`) | ✅ |

**Gate.** Project admin, owner or platform operator, else `403`; a settings-read-only principal is refused
even when it is an owner (`403 security/ledger-denied`). Results are always limited to the project in the
URL, and a token minted for another project gets `401` from the auth wall.

**Query parameters of `events` and `activity`** (all optional, combined with AND; plus the standard `page` / `limit`, max 100):

| Parameter | events | activity | Value |
|---|---|---|---|
| `type` | ✅ | — | one of the 15 event types below |
| `outcome` | ✅ | — | `success` \| `failure` |
| `identifier` | ✅ | — | attempted email, exact match, case ignored |
| `routeClass` | — | ✅ | one of the route classes below |
| `profileId` | ✅ | ✅ | account UUID |
| `ip` | ✅ | ✅ | one exact IPv4 or IPv6 address |
| `ipRange` | ✅ | ✅ | a network in CIDR form, IPv4 or IPv6 (`10.0.0.0/8`, `2001:db8:1:2::/64`); no address bits set past the prefix |
| `since` | ✅ | ✅ | inclusive; ISO 8601 in UTC, ending in `Z` |
| `until` | ✅ | ✅ | exclusive; same format. On activity both bounds compare with the **start** of the hour |

An invalid value, or an unrecognised parameter **name**, is `400 security/invalid-filter` with `field`
naming the parameter, so a misspelt filter never returns unfiltered rows.

`token_reuse_detected` events carry `detail.reason`: `rotated` (a token already exchanged, used again past
the grace window) or `revoked` (a token ended by sign-out, password change, suspension or an earlier reuse).
Events recorded before this was added have no reason.

- **Event types:** `signup`, `signup_rejected`, `login`, `logout`, `oauth_login`, `external_login`,
  `token_refresh`, `token_reuse_detected`, `password_change`, `password_reset_request`,
  `password_reset_complete`, `email_verify`, `verification_email_request`, `account_deletion_request`,
  `account_deletion_complete`.
- **Route classes:** `auth`, `oauth`, `entities`, `comments`, `public`, `users`, `follows`, `connections`,
  `spaces`, `events`, `chat`, `collections`, `db`, `app-notifications`, `reports`, `search`, `storage`,
  `admin`, `steward`, `roles`, `social`, `push-notifications`, `match`, `secure-chat`, `other`.

Response shapes: [`MODELS.md`](MODELS.md) → *SecurityEvent / SecurityActivity*.

**Flags.** A detection rule that matches raises one flag per subject and updates it while it keeps matching.
A flag is evidence, not a verdict. It carries IP addresses and emails under the same gate as the ledger.
- **Filters** on `GET /flags`, all optional and combined with AND, plus `page` / `limit`: `status` (`open` \|
  `dismissed` \| `expired`), `severity` (`low` \| `medium` \| `high`), `rule` (a rule key), `subjectType` (`ip` \|
  `ip_range` \| `profile` \| `email` \| `email_domain`), `subjectValue` (exact match, up to 320 characters), `since`
  (inclusive) and `until` (exclusive), both compared with `lastSeenAt`. Errors as above.
- **Dismissing** sets `suppressUntil` 24 hours ahead. Until then the same rule and subject raise nothing; after it a
  match raises a new flag. A flag that is not open is `409 security/flag-not-open`. Without a `note` (or a body) the
  flag keeps the note it has.
- **Notes** are trimmed, 1 to 2,000 characters, with no control characters except newline and tab. `null` on `PATCH`
  clears one; an empty string is refused. A bad body, or an unknown key in it, is `400 security/invalid-body`.
- An `:id` that is not a UUID is `400 security/invalid-filter` with `field: "id"`. A flag of another project is
  `404 security/flag-not-found`, as a missing one is.

**Detector status.** `GET /status` reports the last run, whether one is `running`, and per rule whether it is `on`,
`off` (`reason: "disabled"`) or `unavailable` (`ledger-too-young`: the ledger doesn't cover the dormant period yet;
`retention-too-short`: it never will at the present retention). All run fields are null or zero for a project that was
never checked. `alerts.lastDelivery` is the latest alert, without its target. `ledger` counts the events of the last
24 hours that have no IP address, or a private one: the IP rules can't use those, and many of them mean the proxy
chain is mis-set.

Response shapes: [`MODELS.md`](MODELS.md) → *SecurityFlag / SecurityDetectorStatus*.

**Security alerts.** When the checker finds new `medium` or `high` flags, it sends the alert target from
`/settings/security` one `POST` per rule, at most once per `alertCooldownMinutes`; flags raised meanwhile are
counted in the next one. A flag is reported again only if its severity rises. Alerts carry the flags' subjects (IP
addresses, emails, account ids) to whatever the target is.
- `generic`: the JSON below, with `x-timestamp` (ms) and `x-signature`, the hex HMAC-SHA256 of
  `${x-timestamp}.${raw body}` under the alert secret (the same scheme as the project webhook).
- `slack`: `{ text, mrkdwn: false, parse: "none" }` for a Slack incoming webhook.
- `ntfy`: plain text to the topic URL, with `Title`, `Priority` (`high` or `default`) and, if a token is set,
  `Authorization: Bearer`. The message is kept within 4,096 bytes, so it may list fewer than 20 flags.

```json
{ "type": "security.alert", "projectId": "…", "rule": "login_guessing_source", "ruleTitle": "Password guessing",
  "severity": "high", "flagCount": 25, "moreFlags": 5, "sentAt": "2026-12-30T12:00:00.000Z",
  "flags": [{ "id": "…", "subjectType": "ip", "subjectValue": "203.0.113.7", "count": 12,
              "firstSeenAt": "…", "lastSeenAt": "…" }] }
```

`flags` lists at most 20 and `moreFlags` counts the rest. A test alert also has `"test": true` and a `message`.
Only a 2xx answer within 5 seconds counts as delivered, and redirects are not followed. A failed alert is retried on
later runs, 5 attempts in all. The same alert can arrive twice if the server stops just after sending it. `reason` is
one of `target refused` (also when the host doesn't resolve), `timed out`, `connection failed`, `http 4xx`,
`http 5xx`, `redirect not followed`.

---

## 3. Response object models (must match `@replyke/core` interfaces)

Every returned object must match the TS interfaces or the typed hooks break. Full field
lists captured in `docs/MODELS.md` (source: `interfaces/models/`):

`Entity`, `Comment` (+ `GifData`, `TopComment`), `User`/`AuthUser`/`UserFull`,
`Reaction` (+ `ReactionCounts`, 9 `ReactionType`s), `Space`/`SpaceDetailed`/`SpacePreview`,
`SpaceMember`, `Rule`, `Conversation`/`ConversationPreview`, `ConversationMember`,
`ChatMessage`, `Follow`, `Connection` (+ its many response shapes), `Collection`,
`File`/`FileImage`, `Image`, `Mention` (user|space), `Project`,
`Event`/`EventRsvp`/`EventInvite`, `PushDevice`, and the 17-variant
`UnifiedAppNotification` union.

**Reaction types (9):** `upvote, downvote, like, love, wow, sad, angry, funny, hug`.
**v6→v7 note:** `Entity`/`Comment` keep legacy `upvotes[]`/`downvotes[]` arrays AND the v7
`reactionCounts` object + `userReaction`. Reproduce both for compatibility.

---

## 4. 🔴 Socket.io realtime contract (the hard part)

**Not** raw WebSocket and **not** drop-in Supabase Realtime. You must run a **socket.io**
server speaking these exact event names.

**Connection** (`context/chat-context.tsx`):
```js
io(socketUrl, { auth: { token: accessToken }, query: { projectId }, autoConnect: true })
```
`socketUrl` = origin of the SDK's base URL (the env var from §0). Authenticate the socket from
`auth.token`, scope it by `query.projectId`.

A refused handshake is a `connect_error` with the message `unauthorized` or `suspended`. `unauthorized`
covers a missing `projectId`, a missing, malformed, expired or wrongly signed token, one of another project, and a
project that a registered DB resolver refuses with a 4xx. The socket client gives
up on any `connect_error`, whatever its message (the SDK reconnects when its access token next rotates), so a
failure on the server's side is not one: the server logs it, waits 2 to 5 seconds and closes the transport, and
the client reconnects by itself. It is never let in meanwhile.

**Server → Client events** (`types/socket.ts` — `ServerToClientEvents`). They go to the conversation's room,
so to people who have it open, unless the row says otherwise:
| Event | Payload |
|---|---|
| `message:created` | `ChatMessage` with `user`, `quotedMessage`, `parentMessage`; `userReactions` is always `[]` in it, nested ones too (it goes to everyone). To the room and to the own room of everyone with access. A deleted parent or quote is blanked, a removed one null. The line posted when a mediation channel closes has `user: null` and goes to the room only |
| `message:updated` | `{ messageId, conversationId, content, gif, mentions, metadata, editedAt }` (an edit, with what the message says when it is sent. One deleted or removed meanwhile is normally not announced, but the window is narrowed, not closed: ignore an update for a message you know is hidden, and one with an older `editedAt` than you have). To the same rooms as `message:deleted` |
| `message:deleted` | `{ messageId, conversationId, userDeletedAt }` (once; a repeated delete emits nothing). To the room and, for one of the newest messages (an inbox row may show it as `lastMessage`; see **Live inbox**), also to the own room of everyone with access |
| `message:removed` | `{ messageId, conversationId }` (a space moderator, a project admin or a steward's escalation; once, removing it again emits nothing; no event restores one). To the same rooms as `message:deleted` |
| `message:reaction` | `{ messageId, conversationId, emoji, userId, delta: 1\|-1, reactionCounts }` |
| `thread:reply_count` | `{ messageId, conversationId, threadReplyCount }` |
| `typing:start` | `{ userId, conversationId }` (not to the sender) |
| `typing:stop` | `{ userId, conversationId }` (not to the sender) |
| `member:joined` | `{ conversationId, member: ConversationMember }` (`member.user` set, mute fields never; when someone is added, and when opening a space's chat first adds someone or brings them back) |
| `member:left` | `{ conversationId, userId }` (to the conversation room and to that user's own room; also on leaving, being removed or being banned from the space) |
| `conversation:updated` | `Partial<Conversation> & { id }` (`{ id, name, description }` after an edit, `{ id, postingPermission }` when a change to the space changes who may post in its chat) |
| `conversation:deleted` | `{ conversationId }` (to the conversation room and to the own room of everyone who had access; also when a space with a chat is deleted) |
| `conversation:created` | `ConversationPreview`, to the own room `user:<projectId>:<userId>` of every member when a direct or group chat is created, the creator included (`unreadCount: 0`, `lastMessage: null`, no `currentMember`), and of someone added to an existing group (the preview they would fetch, with `currentMember`); never for a space's chat, nor for the channels a steward opens for mediation (their people get a notification instead) |
| `message:grant` | in the SDK's types, **never sent**: reputation grants are not built |
| `notification:created` | **not in the SDK's `ServerToClientEvents`** (Agora addition). `UnifiedAppNotification` (full shaped row; room `user:<projectId>:<userId>`, auto-joined on connect) |
| `connect` / `disconnect` | (built-in) |

**Client → Server events** (`ClientToServerEvents`):
| Event | Payload |
|---|---|
| `join:conversation` | `{ conversationId }` |
| `leave:conversation` | `{ conversationId }` |
| `typing:start` | `{ conversationId }` |
| `typing:stop` | `{ conversationId }` |

**Room semantics:** client emits `join:conversation` to subscribe; it is refused silently without access
(see chat **Access** in §2), and losing access takes the person's sockets out of the room. Typing is relayed only from
a socket in the room. A handshake whose token carries another project's `pid` is `unauthorized`. The server fans out
typing/member events to that conversation room. Read state via REST
`POST /chat/conversations/:id/read`. Separately, every authenticated socket is **auto-joined**
server-side to its own `user:<projectId>:<userId>` room (no client emit) — the server fans out
`notification:created` there so the bell/badge updates live for every notification type. Across
multiple API replicas this fan-out crosses processes when `REDIS_URL` is set (socket.io Redis
adapter); otherwise it stays single-process.

**Live inbox.** `message:created` fans out to the
**union** of the conversation room AND the `user:<projectId>:<userId>` room of every member with access — so a
member viewing the inbox (but not in the thread room) still receives the message and can reorder/bump
unread without opening the thread (socket.io dedupes a socket present in both rooms → one delivery).
On a new direct/group conversation the server emits **`conversation:created`** to every member's user room,
the creator's included (their other devices need it), so a brand-new chat appears in each list instantly; the
SDK inserts it. The get-or-create direct branch does NOT re-emit when the conversation already existed.
`member:left` and `conversation:deleted` reach those rooms too, so a chat that ended leaves the list, and so do
`message:updated`, `message:deleted` and `message:removed` of a recent message, so its row shows an edit's new words and
loses hidden ones: a top-level one with fewer
than 5 newer (top-level, not removed by a moderator, deleted ones included). Not only the newest, because a row shows the
last message it was sent, and a slow upload is announced late; so a client must match `messageId` and ignore the event
when its row shows another message. When the newest is hidden, the preview's `lastMessage` is then that message blanked if
its author deleted it, and the one before it if a moderator removed it. Editing or hiding an older message or a thread reply does not
reach them, so a row still showing a message that five or more later ones have passed (a slow or failed upload in a
busy chat) keeps its old words until it refetches; and neither do reactions and `conversation:updated`: a list whose chat is not
open keeps an old name until it refetches. Connection request/accept run through the
same `notification:created` path (no dedicated `connection:*` events).

> **Secure chat (Agora extension — not an SDK contract surface).** The end-to-end-encrypted secure-chat
> surface lives outside this manifest; its full REST + realtime contract is in
> [`docs/SECURE_CHAT.md`](SECURE_CHAT.md). Two notes that touch the shape above: its REST stays at
> `/v7/:projectId/secure-chat/*` (unchanged), but as of the service split it is served by the **separate
> `@agora/secure-chat` process** (a reverse proxy routes that prefix to it, not to the API). Its realtime
> is a **distinct socket.io namespace `/secure`** with its **own event names**, and — because it is a
> separate process — it runs on the engine.io **path `/secure-socket/`** (not the default `/socket.io/`),
> so the secure client connects with
> `io(`${secureChatOrigin}/secure`, { path: "/secure-socket/", auth, query })`. None of this changes the
> plaintext-chat contract documented here.

---

## 5. Entity feed filters (query params on `GET /entities`)

From `interfaces/entity-filters/`:
- **content**: `hasContent`, `includes`, `doesNotInclude`
- **title**: `hasTitle`, `includes`, `doesNotInclude`
- **keywords**: `includes[]`, `doesNotInclude[]`
- **attachments**: `hasAttachments`
- **metadata**: `includes`, `includesAny[]`, `doesNotInclude`, `exists[]`, `doesNotExist[]`
- **location**: `{ latitude, longitude, radius }` (GeoJSON Point on entity)
- plus sort: `createdAt` (first-class chronological, honors `sortDir`) and the score-based
  `hot/top/controversial/decay/gravity/wilson/bayesian`; `new` is the deprecated `createdAt`-desc
  alias (emits `Deprecation: true`, §1). Plus `spaceId`, pagination, `include[]`
  (`space|user|topComment|saved|files`)

---

## 6. Difficulty ranking (honest)

| Layer | Difficulty | Why |
|---|---|---|
| REST CRUD (entities/comments/follows/collections/spaces) | 🟢 easy–med | straight from spec; Supabase handles data |
| Pagination / error envelopes | 🟢 easy | formatting conventions |
| Auth token rotation + RS256 external | 🟡 med | rotation/reuse/grace must be faithful |
| Feed ranking, vote tallies, notification fan-out | 🟡 med | real business logic (triggers + RPC) |
| Socket.io chat realtime | 🔴 hardest | stateful, event-exact, rooms + read state + typing |

**Recommendation:** build REST + auth + schema first; stub the chat module behind a flag
and add the socket.io server last.
