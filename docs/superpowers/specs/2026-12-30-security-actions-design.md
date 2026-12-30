# Security Actions, Visible Restrictions & Appeals — Design

> **Status:** APPROVED (2026-12-30), then revised the same day so suspension follows the SDK (see
> Constraints). No plan yet, nothing built. Project 3 of 4 from
> [`2026-12-29-abuse-defense-brainstorm.md`](2026-12-29-abuse-defense-brainstorm.md), first of three
> slices. Builds on the [signal ledger](2026-12-29-signal-ledger-design.md) (0.24.0) and
> [security detection](2026-12-30-security-detection-design.md) (0.26.0).

Markers: **[Decided]** = Jenova said so. **[Call]** = a choice made while writing this, for her to
check. Unmarked text follows from those.

## Intent

Detection tells the people who run a community that something is wrong. Nothing lets them respond
except an all-or-nothing suspension with no admin screen, no stated reason and no way to contest it.

This project gives them a small set of responses, one per kind of flag, and makes each response
**accountable**: every action is recorded with who took it and why, can be undone, is visible to the
member it lands on, and can be appealed from inside the app.

It is the spine the rest of project 3 hangs on. A human triggers everything here. Rules acting on
their own come in the next slice and will use the same actions, the same record and the same appeal
path.

**[Decided]** Project 3 is built in three slices, in this order:

1. **This one** — action record with undo, a manual action menu, visible restrictions, appeals.
2. **Automation** — rules trigger actions, staff immunity for automation, the circuit breaker, the
   allowlist for our own scripts.
3. **Wider responses** — lockdown modes, read budgets, per-ability probation, honeypots.

## Goals

- Five manual actions: **suspend**, **lock out**, **sign out everywhere**, **block an address**,
  **freeze sign-ups**.
- One record of every action, change and undo, with who and why.
- A restricted member is told what is restricted, until when, and why (a category, plus an optional
  message from the admin).
- A restricted member can appeal from inside the app; admins decide appeals in a queue.
- Everything is done from the admin app's Security tab, starting from a flag or from an account.
- The contract for the member-facing half is fixed here so `../agora-sdk` can build against it.

## Non-goals

- **Anything automatic.** No rule triggers an action. No circuit breaker, no automation allowlist
  (slice 2).
- Throttles, per-ability probation (DMs / links / uploads only), hold-for-review, challenges,
  content purge, new-account or DM lockdown, read budgets, under-attack mode, honeypots, tarpits
  (slices 2–3).
- Blocks by network owner, datacenter, Tor or disposable email domain.
- Linked accounts restricted together, or a ban outliving account deletion (project 4).
- An LLM deciding anything.
- **Changes in `../agora-sdk`.** This design defines the contract and a hand-off note; the SDK work
  is done in that repo on its own release cycle.
- A cross-project operator view. Everything is per project.
- Alerting when an appeal is filed. Appeals show as a count in admin (see *Left for later*).

## Anti-goals

- **A restriction the member cannot see.** No restriction may exist that `GET /restrictions/me` does
  not return to its member.
- **Evidence reaching the member.** The rule, the flag, the admin's private note, IP addresses and
  the name of the admin never appear in any member-facing response.
- **An unrecorded action.** No code path applies, changes or lifts anything without an action-log row
  in the same transaction.
- **The check failing open.** If the restriction check cannot be answered, the request is refused,
  as suspension does today.
- **Breaking the SDK.** No change here may make the server differ further from what the SDK and
  upstream expect of suspension.
- **An admin locking out the project.** Staff cannot be restricted; an admin cannot block the address
  they are on.
- **The narrow door widening.** A locked member reaches their status and their appeal and nothing
  else.

## Constraints

- Every rule in `CLAUDE.md` → Engineering principles applies: the server is the trust boundary, gates
  on every route, zod at the boundary, parameterised SQL, tests in the same change including the
  negative cases, message-only `info`/`error` logs.
- The restriction check runs on **every signed-in request in both apps** (`enforceAuthed` in
  `@agora/core` `middleware/auth.ts`) and on both socket handshakes. It reads Postgres, or the Redis
  index when `REDIS_URL` is set, and the Redis path is fail-closed. Secure chat refuses traffic until
  the index is hydrated. None of that may regress.
- **[Decided] The SDK is the source of truth.** Where the server and the forked SDK disagree, the
  server changes, so the SDK stays compatible with the upstream Sublay server. For suspension the
  SDK and upstream define (`docs.sublay.io` → *Suspensions*; `@agora-sdk/core`
  `errors/SuspendedError.ts`, `config/useAxiosPrivate.ts`, `hooks/user/useUser.ts`):
  - a suspension **blocks writes** and leaves reads, sign-in and managing one's own account open;
  - a blocked request answers `403` with `{ error, code: "user/suspended", reason, endDate }`, both
    of the last two nullable;
  - `AuthUser.suspensions` is `{ reason, startDate, endDate }[]` and the SDK derives `isSuspended`
    from it.

  The server today breaks all three: it sends `auth/suspended`, with no `reason` or `endDate`, and
  refuses reads as well. So the SDK's `SuspendedError` has never fired against Agora. This project
  fixes that. Everything beyond it (the stricter `locked` level, categories, appeals) is an Agora
  extension carried in **added** fields and routes that an upstream-only client ignores.
- `POST /users/:id/suspend`, `DELETE /users/:id/suspend` and `GET /users/:id/suspensions` exist and
  keep working. Today they are gated by `requireProjectAdmin` alone, so the shared demo login can
  suspend and lift. **[Call]** They gain `requireLedgerReader` and the staff rule, like the new routes.
- Suspension today revokes refresh tokens and is checked on each request and at each socket
  handshake. It does **not** touch a socket that is already connected.
- Connection routes are mounted at the `/v7` root, not under `/:projectId`. The locked-door list, the
  suspended-open list and the block middleware must cover them (the project comes from the token there).
- An index that cannot answer throws `503 suspension/index-unavailable` today. That stays.
- Settings-read-only principals (`OPERATOR_RO_EMAILS`) are refused everything in this project, reads
  included, through `requireLedgerReader` — the screens show IP addresses and emails, as the rest of
  the Security tab does. **[Call]** This is stricter than "can look but not act", to match project 2.
- New tables ship their own RLS deny-all. The migration is hand-authored and idempotent, number
  `0079`, journal `when` greater than `1798605786000`. The API's role must own the new tables.
- Single-tenant repo; database access through `getDb()` per call site.
- Security settings are cached for 30 seconds per process (`security-config.ts`).
- Access tokens live `ACCESS_TOKEN_TTL` seconds (default 1800) and carry an issued-at time.

## Approaches

How restrictions are stored and checked. **[Decided]** A.

- **A. Grow the suspension table.** `user_suspensions` gains a kind and the new fields; the one
  existing check learns levels. Blocks, appeals and the action log are new tables. One check, in one
  place, for both apps; the old endpoints keep working. Cost: it changes the most security-critical
  check in the codebase.
- **B. Leave suspension alone, add tables beside it.** Lowest risk to what works, but two restriction
  models forever, a second check on every request, and appeals and "what is restricted" must stitch
  them together.
- **C. The action log is the only truth.** Undo and history for free, but the per-request check would
  depend on replaying history, on the one path that must be fast and fail closed.

A was chosen because a single check is easier to keep correct than two, and the log stays a record
rather than something requests depend on.

## Design

### Words

- **Restriction** — a limit on one account: `suspended` (cannot take part) or `locked` (cannot read either). A row in `user_suspensions`.
- **Block** — a limit on an address or range, for one project.
- **Freeze** — sign-ups closed for one project.
- **Action** — one thing an admin did. A row in the action log.

### The five actions

| Action | Lands on | Who may | Member sees | Appeal |
|---|---|---|---|---|
| Suspend | one account | project admin | can read, cannot take part | yes |
| Lock out | one account | project admin | status screen only | yes |
| Sign out everywhere | one account | project admin | must sign in again | no |
| Block an address | IP or range | project owner | plain refusal | no |
| Freeze sign-ups | the project | project owner | "sign-ups are closed" | no |

**[Decided]** Account actions and appeal decisions: project admins and owners. Blocks and the freeze:
project owners. Stewards have none of it. Operators satisfy both, as everywhere.

**[Decided]** Staff cannot be restricted. Applying a restriction to, or ending the sessions of, an
account that is an operator or holds any `project_roles` grant in this project (owner, admin,
steward) is refused with `409 security/target-is-staff`. Remove the role first. **[Call]** The
existing enforcement bypass for operators and owners stays as it is, as a second line.

### Restrictions

`user_suspensions` gains:

| Column | Meaning |
|---|---|
| `kind` | `suspended` \| `locked` \| `sessions_ended` (see below). Default `suspended` for new rows. **Existing rows become `locked`**: they were applied when suspension refused everything, and must not loosen |
| `category` | `spam` \| `harassment` \| `automated_activity` \| `rules` \| `other`. Default `other` |
| `note` | The admin's private note. Never leaves admin |
| `applied_by_id` | Profile of the admin; null on old rows. `on delete set null` |
| `flag_id` | The flag it was taken from, if any. `on delete set null` |
| `appeals_closed` | An admin has closed appeals on this restriction |

**[Call]** The existing `reason` column is already returned to the member in `AuthUser.suspensions`,
so it **is** the member-facing message. It keeps its name in the database and the old shape, and is
called `message` in the new shapes. The table keeps its name; renaming it buys nothing.

**[Decided]** The member is told a fixed **category** (required) and an optional **message** (up to
500 characters) written by the admin. The category is a stable code the SDK can translate.

Rules:

- **One active restriction per account.** [Call] Applying when one is active is `409
  security/already-restricted`; change it instead (kind, end date, message, note). Existing data may
  hold several active rows; the check uses the strictest.
- An end date is optional. Null means until lifted.
- Applying `locked`, or changing `suspended` → `locked`, revokes refresh tokens. Applying `suspended` does not: the
  member keeps reading.
- Lifting sets the end date to now and keeps the row, as today.

**What each level allows**

`suspended` — the upstream meaning. The member signs in, reads everything as before, and cannot
take part. The blocked and open sets follow upstream's list:

- **Blocked:** creating, editing, deleting, publishing or reacting to entities and comments; creating
  or joining a space and adding a member; starting or updating a conversation, changing its members,
  sending, editing, deleting or reacting to messages; creating or changing events, hosts, invites and
  RSVPs; collections; following and requesting, accepting or declining a connection; reporting;
  uploads and file deletes; custom-table row writes.
- **Open:** every read; sign in, sign out, refresh; editing one's own profile; deleting one's own
  account; notifications and push settings; OAuth identities; blocking and unblocking; unfollowing;
  removing a connection; leaving a space or conversation; marking read and muting; deleting a
  conversation; and the two routes under *Member API*.
- **[Call]** Upstream also leaves a suspended space admin's or moderator's powers in that space
  intact (moderating, bans, roles, editing the space). Followed here, for compatibility. Adding a
  suspended account to a space is refused (`403 space/user-cannot-be-added`), as upstream.
- **[Call]** Agora routes upstream does not have (secure chat, social, steward, public, search asks)
  are classified by the same principle: taking part is blocked, reading and self-management are open.
  In secure chat that means device upkeep stays open and sending a message or creating or changing a
  group is blocked.

It is enforced as **default-deny**: a request that is not `GET`, `HEAD` or `OPTIONS` is refused for
a suspended member unless its route is on an explicit open list in `@agora/core`, pinned by a unit
test. A new write route is therefore blocked for suspended members until someone classifies it.
`POST` routes that only read (semantic search is one) are on the list. Both sockets accept the
handshake; events that write are refused.

`locked` — **[Decided]** the narrow door, an Agora extension for when reading must stop too
(scraping, harassment). The member can sign in, refresh, sign out, and reach:

- `GET /restrictions/me`
- `POST /restrictions/:id/appeals`

Every other signed-in route is refused, and both sockets refuse the handshake with the word
`suspended` (the word the SDK already knows). The door is an explicit list in `@agora/core`, pinned
by a unit test like the auth-wall allowlist, so a new route is closed to locked members by default.
This is what the server calls "suspended" today.

`sessions_ended` — not a restriction; see *Sign out everywhere*.

**The check.** `hasActiveSuspension(profileId): boolean` becomes a lookup returning the level
(`none` | `suspended` | `locked`) and the sessions cut-off, if any. The Redis index holds the same
per profile. Fail-closed behaviour, the boot hydrate, the reconcile cron and the secure-chat
readiness gate all carry over; an index that cannot answer refuses the request with the existing `503
suspension/index-unavailable`, never lets it through. The reconcile must also drop expired rows, as
it does today.

**Sockets.** [Call] Both socket servers check the level at the handshake, as today, and also
re-check each open connection every 30 seconds and on every writing event. A connection whose
account is now `locked`, or whose token predates a sessions cut-off, is disconnected; a
`suspended` one has its writing events refused. No signal between processes is needed, at the cost
of up to 30 seconds. The operator/owner bypass applies here as on requests.

**Error shape.** One refusal, for both levels, exactly as the SDK expects, plus one added field:

```json
{ "error": "This account is suspended and cannot perform this action.",
  "code": "user/suspended",
  "reason": "We saw request patterns that look scripted.",
  "endDate": "2027-01-14T00:00:00.000Z",
  "restriction": { "id": "…", "kind": "locked", "category": "automated_activity" } }
```

`reason` is the member-facing message and `endDate` the end date; both may be null. `restriction`
is the Agora extension that tells a newer client which level it is. `auth/suspended` is retired:
nothing reads it (the SDK never matched it), and the tests that pin it change with it.

`AuthUser.suspensions` lists the member's rows of kind `suspended` **and** `locked`, in its
unchanged shape, so the SDK's `isSuspended` is true for both. It gains nothing.

### Sign out everywhere

For an account that looks taken over. It revokes every refresh token **and** refuses access tokens
issued before that moment, so whoever holds a stolen token is out at once, not when it expires.

It is stored as a row of kind `sessions_ended` whose start is the cut-off and whose end is the
cut-off plus `ACCESS_TOKEN_TTL` — after that no older token can still be valid, so the row is inert.
The check compares the token's issued-at with the cut-off and answers `401` as for an expired token,
so the client's normal sign-in flow takes over.

It has no category, no message and no appeal, is not returned by `GET /restrictions/me`, and does not
count as the account's "one active restriction". **[Call]** No notification is sent: the member is
signed out and sees the sign-in screen. An admin who wants them to change their password says so by
another channel. (A forced password reset is slice 2's "challenge".)

### Address blocks

New table `security_ip_blocks`:

| Column | Meaning |
|---|---|
| `id`, `project_id` | |
| `range` | `cidr`. A single address is stored as `/32`; an IPv6 address is widened to its `/64`, the same grouping detection uses |
| `scope` | `all` \| `signup` |
| `note` | Private |
| `flag_id` | Optional |
| `created_by_id`, `created_at` | |
| `expires_at` | **Required** [Call]: addresses change hands. Default 24 hours, at most 90 days |
| `lifted_at`, `lifted_by_id` | |

Limits, refused with `400 security/invalid-block` and a message:

- no range wider than IPv4 `/16` or IPv6 `/32`;
- no private, loopback, link-local, CGNAT or otherwise never-a-subject address (the detection list);
- **not the address the request came from** — an owner cannot block themself;
- at most 500 active blocks per project.

Enforcement is a middleware in both apps on the project-scoped routes, after the project is resolved
and before the auth wall. It reads the client address the way the ledger does (`ledgerIp`). A request
whose address cannot be determined is **not** blocked: there is nothing to match, and refusing it
would close the project behind a mis-set proxy. `SECURITY.md` must say so.

- `scope: all` → every project-scoped route answers `403 security/address-blocked` with the plain
  message "Requests from this address are not accepted." Nothing else.
- `scope: signup` → only account creation is refused (native sign-up, and an OAuth callback that
  would create a new account), with the same code.

Blocked requests are still counted in the activity ledger. The active blocks for a project are cached
per process for 30 seconds, so a new block or a lift takes up to that long to bite on each replica.

A block also applies to both socket handshakes and to the root-mounted connection routes. It does
not apply to `/health` or the internal cron routes.

**[Call]** Staff are not exempt. The block runs before any token is read, and reading one first
would put token verification in front of the cheapest refusal. An owner caught inside another
owner's range is let back in by that owner, an operator, or the expiry. The cache of active blocks
lives in `@agora/core`, since secure chat cannot reach the API's settings cache.

### Sign-up freeze

Stored in the project's security settings: `signups.frozen` and `signups.frozenUntil` (null = until
turned off). It is changed only through its own action routes, never through `PATCH
/settings/security`, so it is always logged.

While frozen, account creation answers `403 auth/signups-closed` ("Sign-ups are closed for now.").
**[Call]** "Account creation" means every path that would insert a profile, for the freeze and for a
`signup`-scope block alike: native sign-up, a first sign-in that creates the profile
(`ensureProfile`), `POST /auth/verify-external-user` for an identity with no profile, and an OAuth
callback for one. The callback is a browser redirect, so it reports the code through its existing
error redirect. Existing members sign in as usual. `PATCH /settings/security` must refuse
`signups.frozen*` in its body and keep the stored values when it saves the rest. Up to 30 seconds' delay per replica, from the settings cache. An expired `frozenUntil` is
simply ignored by the check; no job is needed to clear it.

### The action log

New table `security_actions`, append-only:

| Column | Meaning |
|---|---|
| `id`, `project_id`, `created_at` | |
| `action` | see below |
| `target_type` | `account` \| `ip` \| `project` |
| `target_value` | profile id, range, or the project id — text, kept after the target is deleted |
| `actor_id` | Profile of the admin. `on delete set null` |
| `actor_kind` | `admin`. (`rule` is reserved for slice 2) |
| `category`, `note` | As given |
| `flag_id` | Optional. `on delete set null` |
| `restriction_id`, `block_id`, `appeal_id` | Whichever applies. `on delete set null` |
| `detail` | `jsonb`: what changed, including the values an undo needs |
| `undoes_id` | The action this one undoes |

Actions: `restriction_applied`, `restriction_changed`, `restriction_lifted`, `sessions_ended`,
`address_blocked`, `address_unblocked`, `signups_frozen`, `signups_unfrozen`, `appeal_decided`,
`appeals_closed`, `appeals_reopened`.

The row is written in the same transaction as the change. The old suspend endpoints write rows too.

**Undo.** An admin who could have taken the opposite action can undo one. An undo is itself an
action row with `undoes_id` set; an action can be undone once. **[Call]** Only the **latest** action
on a target can be undone; an older one answers `409 security/cannot-undo`, so an undo never
overwrites a later change.

| Action | Undo |
|---|---|
| `restriction_applied` | lift it |
| `restriction_changed` | put back the previous kind, end date and message |
| `restriction_lifted` | restore the end date it had, if that is still in the future or was null; otherwise `409 security/cannot-undo` |
| `address_blocked` / `address_unblocked` | the opposite, restoring the original expiry |
| `signups_frozen` / `signups_unfrozen` | the opposite |
| `appeals_closed` / `appeals_reopened` | the opposite |
| `sessions_ended`, `appeal_decided` | cannot be undone (`409 security/cannot-undo`). An appeal decision is corrected by changing the restriction |

An undo that would break a rule (for example restoring a restriction when the account now has
another active one) is refused with the rule's own error.

**Retention.** [Call] Action rows, lifted or expired blocks, and decided appeals are deleted by the
existing ledger purge after `SECURITY_EVENT_RETENTION_DAYS`, but never while the restriction or block
they belong to is still active. Restriction rows themselves are not purged: they are the member's
history and `AuthUser.suspensions` reads them.

### Appeals

New table `security_appeals`:

| Column | Meaning |
|---|---|
| `id`, `project_id`, `created_at` | |
| `restriction_id` | `on delete cascade` |
| `profile_id` | The member. `on delete cascade` |
| `statement` | 1–2000 characters, the member's words |
| `status` | `open` \| `lifted` \| `reduced` \| `upheld` |
| `decided_by_id`, `decided_at` | |
| `decision_message` | Optional, up to 500 characters, shown to the member |

One open appeal per restriction (partial unique index).

**[Decided]** A member may appeal a restriction when all of these hold:

- it is theirs, active, and of kind `suspended` or `locked`;
- appeals on it are not closed;
- it has no open appeal;
- it has never been appealed, **or** the last decision was at least 30 days ago and the restriction
  has no end date or more than 30 days left to run.

`reduced` counts as a decision for that timing, like `upheld`.

Otherwise `409 security/appeal-not-allowed`. The status route says when the next appeal is possible,
so the client need not guess.

**Deciding.** An admin picks one:

- **Lift** — the restriction ends now.
- **Reduce** — a shorter end date, or `locked` → `suspended`, or both. It must be a real
  reduction; the server refuses anything stricter.
- **Uphold** — nothing changes.

Each writes `appeal_decided` and, for lift and reduce, the matching restriction action. **[Decided]**
Any project admin may decide any appeal, including on a restriction they applied; who decided is
recorded. **[Decided]** An admin can close appeals on a restriction, which also ends an open appeal
as `upheld`, and can reopen them.

The member learns the outcome from `GET /restrictions/me`. **[Call]** No notification is sent in this
version: a new notification type is a contract change for the SDK's typed list, and a suspended
member could not read their notifications anyway.

### Member API

Both under `/v7/:projectId`, both behind the auth wall, both open to suspended and locked members.

**`GET /restrictions/me`** — the caller's active restrictions (zero or one today; an array so slice 3
can add more).

```json
{ "restrictions": [ {
    "id": "…", "kind": "locked", "category": "automated_activity",
    "message": "We saw request patterns that look scripted. Appeal if this is a mistake.",
    "startedAt": "2026-12-30T19:00:00.000Z", "until": "2027-01-14T00:00:00.000Z",
    "appeal": {
      "canAppeal": true, "nextAppealAt": null, "closed": false,
      "latest": null
    } } ] }
```

`appeal.latest`, when there is one: `{ id, status, statement, createdAt, decidedAt, decisionMessage }`.
`nextAppealAt` is set when a later appeal will become possible and null otherwise.

**`POST /restrictions/:id/appeals`** — body `{ statement }`. `201` with the appeal in the shape above.
`404` for a restriction that is not the caller's (never `403`: its existence is not theirs to learn),
`409 security/appeal-not-allowed` when the rules above say no.

Nothing here returns the note, the flag, the rule, an IP address, or who applied or decided.

### Admin API

All under `/v7/:projectId/admin/security`, all `requireAuth` then `requireLedgerReader`. Routes marked
**owner** also call `requireProjectOwner`.

| Route | Does |
|---|---|
| `GET /accounts/:profileId` | The account's restrictions (all, newest first), open flags naming it, appeals and recent actions |
| `POST /restrictions` | Apply: `{ profileId, kind, category, message?, note?, until?, flagId? }` |
| `PATCH /restrictions/:id` | Change `kind`, `until`, `category`, `message`, `note`, `appealsClosed` |
| `POST /restrictions/:id/lift` | Lift: `{ note? }` |
| `POST /accounts/:profileId/end-sessions` | Sign out everywhere: `{ note?, flagId? }` |
| `GET /blocks` | Active and past blocks, paginated, filter by state |
| `POST /blocks` — **owner** | `{ range, scope, expiresAt?, note?, flagId? }` |
| `POST /blocks/:id/lift` — **owner** | |
| `POST /signups/freeze` — **owner** | `{ until?, note? }` |
| `POST /signups/unfreeze` — **owner** | |
| `GET /actions` | The log, newest first, paginated; filter by action, target, actor, flag |
| `POST /actions/:id/undo` | Gate is that of the opposite action |
| `GET /appeals` | Paginated; filter by status; `open` first |
| `GET /appeals/:id` | The appeal with its restriction and the account's history |
| `POST /appeals/:id/decide` | `{ outcome: "lift" \| "reduce" \| "uphold", until?, kind?, message? }` |

Lists use the standard `{ data, pagination }` envelope. Unknown query parameters are refused, as on
the other security reads. Every target profile is checked to belong to this project (`404` if not).

`GET /admin/security/status` gains `signups: { frozen, frozenUntil }`, `openAppeals` and
`activeBlocks`. `GET /flags/:id` gains `actions`: the log rows that name the flag.

The old routes: `POST /users/:id/suspend` applies a `suspended` restriction (the upstream meaning: writes
blocked — **looser than this route's effect today**; use the new route for `locked`) with category `other`
(its `reason` is the message) and now answers `409` when one is already active; `DELETE
/users/:id/suspend` lifts every active restriction of either kind; `GET /users/:id/suspensions` is
unchanged. All three write action rows.

### Admin UI

The Security tab gains three views beside Flags and Ledger, and action buttons on a flag. It follows
the existing tab's layout and components. Owner-only controls are shown disabled with a reason to
other admins, as Settings → Security does.

```
Security   [ Flags ]  [ Appeals 2 ]  [ Actions ]  [ Blocks ]  [ Ledger ]

┌ Sign-ups are frozen until 31 Dec 09:00 ─────────────── [ Unfreeze ] ┐
```

**A flag** shows the actions that fit its subject, and what has already been done from it:

```
Flag  ·  scraper_reads  ·  medium  ·  account  sam@example.com
…evidence…
Actions taken:  none
[ Suspend ]  [ Lock out ]  [ Sign out everywhere ]  [ View account ]
```

- subject is an **account** → the three account actions and *View account*;
- subject is an **address** → *Block this address*, with the range prefilled and a scope choice;
- a **sign-up** rule → *Freeze sign-ups* as well.

A flag about failed sign-ins holds an attempted email, not an account; it offers account actions
only when that email belongs to an account in the project.

**Applying a restriction** is one dialog:

```
Suspend sam@example.com
Until      ( ) 24 hours  ( ) 7 days  ( ) 30 days  ( ) a date…  ( ) until lifted
Reason     [ automated activity ▾ ]            ← the member sees this
Message    [                                ]  ← the member sees this (optional)
Note       [                                ]  ← private
  They will still be able to read. To stop that too, lock them out.
                                   [ Cancel ]  [ Suspend ]
```

The two member-visible fields are labelled as such, and the dialog shows the member's view of the
text before it is sent.

**Account view** — reached from a flag, an appeal, an action row, or by pasting a profile id or email
into a lookup field: current restriction with change and lift, history, open flags, appeals, recent
actions.

**Appeals** — the queue, open first, with a count on the tab. An appeal shows the member's statement,
the restriction, the note, and the flag's evidence side by side, with Lift / Reduce / Uphold, an
optional message to the member, and *Close appeals on this restriction*.

**Actions** — the log: when, who, what, on whom, the note, and **Undo** where it applies (with a
confirmation saying exactly what will change).

**Blocks** — active blocks with expiry and lift; past ones below; *Block an address* for owners.

**[Call]** Text sketches only here. The screens reuse the existing Security tab's parts, so there is
no new look to choose; if that turns out wrong while planning, mock-ups come first.

### Contract and the SDK hand-off

`packages/contract` gains the kinds, categories, appeal statuses, action names, the member shapes
(`Restriction`, `RestrictionAppeal`), the admin shapes, and the zod request schemas. The database
schema in `@agora/core` imports the lists from it, as detection does.

`docs/MANIFEST.md` and `docs/MODELS.md` document both halves. A new
`docs/SDK-RESTRICTIONS-HANDOFF.md` tells the SDK's author what to build:

- nothing is needed for the base behaviour: `SuspendedError`, `isSuspended` and `activeSuspension`
  start working as upstream intends once the server sends `user/suspended`;
- read the added `restriction` field to tell `locked` from `suspended`;
- a `useRestrictions()` hook over `GET /restrictions/me`, and an appeal call;
- locked: show the status screen and stop calling everything else; expect both sockets to refuse;
- `403 auth/signups-closed` and `403 security/address-blocked` on the sign-up and sign-in screens.

### Tests

Unit (pure): the appeal-eligibility rules with the 30-day edges; "is this a reduction"; the undo
table; block-range validation (widths, private ranges, IPv6 widening, own address); the locked-door
and suspended-open lists pinned as lists; the strictest-level pick; the sessions cut-off comparison;
shapers, asserting the member shapes carry no note, flag, actor or address.

Integration (real Postgres), negatives first:

- a locked member reaches only the two door routes, on both apps, and neither socket;
- every refusal is `403 user/suspended` with `reason` and `endDate`, for both levels;
- a suspended member can read, and can do each thing on upstream's open list;
- a suspended member cannot write through any other route (a sweep over the mounted routes, so a new write
  route fails the test until it is classified);
- a token issued before a sessions cut-off is refused, one issued after is accepted;
- a member cannot read or appeal another member's restriction;
- staff cannot be restricted; a non-owner admin cannot block or freeze; a settings-read-only login is
  refused every route;
- a blocked address is refused on both apps and a sign-up-scope block refuses only account creation;
- a freeze refuses native and OAuth account creation and not sign-in;
- every mutation writes exactly one action row per change, and undo restores the prior state;
- the old suspend endpoints still work and write action rows;
- with Redis configured: the index answers levels, and an unreachable Redis refuses the request.

Admin app: view logic as pure functions with unit tests, as today. Then a browser pass by hand over
every screen and each role, as was done for detection.

### Documentation

`docs/SECURITY.md` (what an admin can do, what a member is told, the limits below), `docs/MANIFEST.md`,
`docs/MODELS.md`, `docs/SDK-RESTRICTIONS-HANDOFF.md`, `CHANGELOG.md` with an *Upgrading* note,
`ROADMAP.md`, the admin Help page, `CLAUDE.md` (the locked-door and suspended-open lists as a handler
convention: a new write route must be classified).

## Known limits to state in the docs

- A block or a freeze takes up to 30 seconds to bite on each replica.
- A request whose client address cannot be determined is never blocked.
- A block stops an address, not a person: a VPN or a new network gets around it.
- A suspended member can still read everything they could before, including to scrape; locking out
  is the answer to that.
- A suspended space admin or moderator keeps their powers in that space, as upstream.
- Sign out everywhere ends sessions; it does not change the password. Whoever knows the password can
  sign in again.
- Deleting an account deletes its restrictions and appeals. The action log keeps the profile id.
  A ban that outlives deletion is project 4.
- An account already connected by socket keeps its connection for up to 30 seconds after it is
  locked out or signed out everywhere.
- A restricted member who is also an operator or project owner is not stopped by the check, and a
  sessions cut-off does not apply to them. Staff
  cannot be restricted in the first place, but a role granted *after* a restriction makes it inert.
- Until the SDK ships its half, a locked member sees the SDK's ordinary suspended handling on every
  request, with no status screen or appeal.

## Left to the builder

- The exact Redis layout for levels and cut-offs, and its migration from the present set, without a
  window in which a suspended member is let through during a rolling deploy.
- The open list route by route (upstream's list is the reference), the read-only `POST` routes and
  the writing socket events, from the routers.
- Where the sweep test gets its list of mounted routes.
- Whether the block middleware shares the settings cache or keeps its own.
- Index choices on the new tables.
- Component breakdown in the admin app.

## Left for later

- Tell someone when an appeal is filed (alert address or admin push).
- Notify the member of a decision, once the SDK has a notification type for it.
- An admin Users page; the account view here is reached by lookup, not by browsing.
- Everything listed under Non-goals.
