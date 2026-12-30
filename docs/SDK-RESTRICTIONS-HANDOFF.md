# Spec: restrictions and appeals — SDK hand-off

**Owner:** agora-server (contract) → **Implementer:** agora-sdk
**Status:** server side **DESIGNED, NOT BUILT**. Design:
[`2026-12-30-security-actions-design.md`](superpowers/specs/2026-12-30-security-actions-design.md).
Routes, codes and shapes below can still change until it ships; build against a server release that
lists it in `CHANGELOG.md`.
**Repos:** server `../agora-server` · SDK `../agora-sdk` (`@agora-sdk/core`, `react-js`,
`react-native`, `expo`) · secure-chat client packages, wherever they live
**Date:** 2026-12-30

---

## 1. The rule

**The SDK is the source of truth.** Where the Agora server and the SDK disagree, the server changes,
so the SDK stays compatible with the upstream Sublay server. This hand-off therefore has two parts:

- **§2 — nothing to do.** The server is being corrected to what the SDK already expects of
  suspension.
- **§3–§5 — additions.** Agora extensions the SDK may adopt. Each is carried in an added field or a
  new route that an upstream-only build ignores, and each must degrade cleanly against a server that
  lacks it (upstream included).

## 2. What the server is fixing (no SDK change)

`@agora-sdk/core` v2.3.0 expects, as upstream documents:

- a suspension blocks **writes**; reads, sign-in and managing one's own account stay open;
- a blocked request answers `403 { error, code: "user/suspended", reason, endDate }`;
- `AuthUser.suspensions` is `{ reason, startDate, endDate }[]`, from which `useUser()` derives
  `isSuspended` and `activeSuspension`.

Agora today sends `auth/suspended` with no `reason` or `endDate`, and refuses reads too, so
`SuspendedError` (`config/useAxiosPrivate.ts`) has never fired against it. After the server change:

- the code is `user/suspended`, with `reason` and `endDate` at the top level (both nullable);
- a suspended member can read, and the blocked and open sets follow upstream's list (blocked:
  content, reactions, joining, chat sends, events, collections, follows and connection requests,
  reports, uploads, custom-table writes; open: reads, auth, own profile and account, notification and
  push settings, OAuth identities, block/unblock, unfollow, remove connection, leave, mark read, mute,
  delete a conversation);
- `auth/suspended` is no longer sent.

**To verify on the SDK side, once a server build exists:** `SuspendedError` fires on a blocked write
with `reason` and `endDate` filled; no token refresh and no retry follow it; optimistic updates roll
back; `isSuspended` is true. No code change is expected. If one turns out to be needed, that is a
server bug — report it rather than working around it.

## 3. Agora extensions on the server

### 3.1 A second, stricter level: `locked`

Agora adds a level upstream does not have, for when reading must stop too. A locked member can sign
in, refresh, sign out, and reach the two routes in §3.3. **Every other request is refused**, and both
sockets refuse the handshake with the word `suspended`.

To an SDK that knows nothing of it, a locked member looks like a suspended one whose reads also
fail: every request rejects with `SuspendedError`, and the member is in `AuthUser.suspensions`, so
`isSuspended` is true. That is coherent, if blunt.

### 3.2 One added field on the refusal

```json
{ "error": "This account is suspended and cannot perform this action.",
  "code": "user/suspended",
  "reason": "We saw request patterns that look scripted.",
  "endDate": "2027-01-14T00:00:00.000Z",
  "restriction": { "id": "0b6c…", "kind": "locked", "category": "automated_activity" } }
```

`restriction` is absent on upstream and on older Agora servers. `kind` is `"suspended"` or
`"locked"`; treat an unknown value as `"locked"`.

### 3.3 Two member routes

Base path `/v7/:projectId`. Signed-in member. Open to suspended and locked members.

**`GET /restrictions/me`** → `200`

```json
{ "restrictions": [ {
    "id": "0b6c…",
    "kind": "locked",
    "category": "automated_activity",
    "message": "We saw request patterns that look scripted. Appeal if this is a mistake.",
    "startedAt": "2026-12-30T19:00:00.000Z",
    "until": "2027-01-14T00:00:00.000Z",
    "appeal": { "canAppeal": true, "nextAppealAt": null, "closed": false, "latest": null }
} ] }
```

| Field | Type | Notes |
|---|---|---|
| `kind` | `"suspended" \| "locked"` | Unknown → treat as `locked` |
| `category` | `"spam" \| "harassment" \| "automated_activity" \| "rules" \| "other"` | Stable code; translate in the app. Unknown → `other` |
| `message` | `string \| null` | The same text as `reason`. Plain text — never render as HTML or markdown |
| `until` | ISO string \| `null` | The same moment as `endDate`. `null` = until lifted |
| `appeal.canAppeal` | `boolean` | The only thing to gate the appeal button on |
| `appeal.nextAppealAt` | ISO string \| `null` | When a new appeal becomes possible, if it will |
| `appeal.closed` | `boolean` | An admin closed appeals on this restriction |
| `appeal.latest` | object \| `null` | `{ id, status, statement, createdAt, decidedAt, decisionMessage }` |
| `appeal.latest.status` | `"open" \| "lifted" \| "reduced" \| "upheld"` | |
| `appeal.latest.decisionMessage` | `string \| null` | From the admin, for the member. Plain text |

The array holds the member's **active** restrictions: none or one today. Keep it an array.

**`POST /restrictions/:id/appeals`** — body `{ "statement": "…" }` (1–2000 characters) → `201` with
the appeal in the `appeal.latest` shape.

| Status | Code | When |
|---|---|---|
| `400` | validation, naming `statement` | Empty or too long |
| `404` | — | Not the caller's restriction, or no longer active |
| `409` | `security/appeal-not-allowed` | Already open, closed by an admin, or too soon |

The server decides eligibility (one open appeal; after a decision, another 30 days later if the
restriction has no end or more than 30 days left). Do not re-implement it; read `canAppeal`.

### 3.4 Other new refusals

| Status | Code | Where it shows | Meaning |
|---|---|---|---|
| `403` | `auth/signups-closed` | sign-up, first OAuth or external sign-in | Account creation is closed for this project |
| `403` | `security/address-blocked` | any request, and both socket handshakes | The caller's network is blocked for this project |
| `401` | as an expired token | any request | An admin ended the account's sessions |
| `503` | `suspension/index-unavailable` | any request (existing) | The server cannot check; retry, do not show a restriction |

### 3.5 Realtime

- **Suspended:** handshake succeeds, events arrive; events that write are refused.
- **Locked:** handshake refused with `suspended`; an open connection is closed within about 30
  seconds.
- **Secure chat, suspended:** device upkeep works, so received messages still decrypt; sending and
  creating or changing a group are refused with `user/suspended`.

### 3.6 Never sent

Who applied a restriction, why it was detected, or any address.

## 4. What to build (all optional for compatibility, needed for the experience)

### 4.1 Errors (`@agora-sdk/core`)

- Keep `SuspendedError` as it is. Add optional `kind`, `restrictionId` and `category`, read from
  `data.restriction` when present. No new class for suspension; the upstream shape stays the base.
- Typed outcomes for `auth/signups-closed` and `security/address-blocked`. These arrive on the
  **public** client too (sign-up, sign-in, OAuth), not only through the private interceptor. The
  OAuth callback is a browser redirect: the code comes through the error redirect the SDK already
  parses. Neither may trigger a token refresh.
- `hooks/search/useAskContent.ts` already special-cases `user/suspended`; nothing to add there.

### 4.2 State and hooks

- **`useRestrictions()`** → `{ restrictions, active, loading, error, refetch, appeal }`
  - fetches `GET /restrictions/me` once signed in;
  - a `404` means the server has no such route (upstream, or an older Agora): report "unsupported",
    not an error, and derive what it can from `AuthUser.suspensions`;
  - `appeal(restrictionId, statement)` posts, then updates the cached restriction;
  - refetch on app foreground or window focus, on any `SuspendedError`, after `appeal()`, and when
    `until` passes.
- **`useUser()`**: `isSuspended` and `activeSuspension` unchanged. Add `isLocked` (true only when the
  active restriction's `kind` is `locked`) and `restriction`.
- A `SuspendedError` for a member the state believed unrestricted means the state is stale: refetch.

### 4.3 Behaviour

- **Suspended:** unchanged from upstream — reads work, writes reject with `SuspendedError`.
- **Locked:** stop the traffic that will only be refused (feeds, notification polling, push
  re-registration, both sockets); keep sign-out, refresh and `useRestrictions`. Do not auto-reconnect
  chat while locked; reconnect when the lock clears. Data hooks should reject, not render "empty".
- **Sessions ended:** nothing new. Verify the refresh-then-sign-out path ends at the sign-in screen
  once, without looping.

### 4.4 UI packages (optional)

One small component: a restriction notice (level, until, category label, message, appeal form or
appeal status). All copy overridable. Suggested labels: Spam · Harassment · Automated activity ·
Breaking the community's rules · Other.

### 4.5 Types

`Restriction`, `RestrictionAppeal`, `RestrictionKind`, `RestrictionCategory`, `AppealStatus` in
`interfaces/models`, named as in `@agora-server/contract`.

## 5. Compatibility

| Server | SDK without §4 | SDK with §4 |
|---|---|---|
| Upstream Sublay | As today | As today; `useRestrictions` reports unsupported |
| Agora before this work | As today (suspension handling does not fire) | Same; `useRestrictions` unsupported |
| Agora with this work | Suspension works as upstream; a locked member sees every request rejected as suspended | Status screen and appeals |

No request the SDK sends today changes shape.

## 6. Tests to write

- Against the corrected server: the §2 checks, with **no** SDK change.
- Interceptor: `restriction` present and absent; the two project-wide codes; no refresh, no retry.
- `useRestrictions`: empty, one, `404` unsupported, refetch after `SuspendedError`, after `appeal()`
  success and `409`, clearing when `until` passes.
- `useUser`: existing suspension fixtures unchanged; `isLocked` only for `locked`.
- Locked: no feed, notification or socket traffic starts; sign-out works.
- Sessions ended: one clean sign-out, no loop.

## 7. Demo harness (`../agora-demo`)

An admin applies a restriction from the admin app's Security tab. Worth adding to the **Me** tab:
the current restriction, the appeal form, and a button that attempts a write.

## 8. Open on the server side

Check the shipped `docs/MANIFEST.md`:

- the route-by-route open list for suspended members on Agora-only routes;
- which socket events count as writes;
- whether an appeal decision later gets its own notification type (not in the first version).
