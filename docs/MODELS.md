# Agora — Response Model Reference

Field-level shapes the API must return, transcribed from `@replyke/core/src/interfaces/models/`.
These double as the source of truth for the Postgres schema (`db/`). Dates serialize as ISO strings.

## Entity
`id, foreignId?, shortId, projectId, sourceId?, spaceId?, space?, userId?, user?, title?, content?,
mentions[], attachments[](jsonb), files?[], keywords[], upvotes[] (v6 legacy), downvotes[] (v6 legacy),
reactionCounts (v7), userReaction?, repliesCount, views, score, scoreUpdatedAt, location?(GeoJSON Point),
metadata(jsonb ≤10KB), topComment?, isSaved?, createdAt, updatedAt, deletedAt?, isDraft?, public,
moderationStatus(approved|removed|null), moderatedAt?, moderatedById?, moderatedByType(client|user), moderationReason?`
`include`: space | user | topComment | saved | files
- `public` (boolean, required): Internet-visibility flag (Agora extension): `true` ⇒ readable
  anonymously via `/public/*`. Default `false`.

## Comment
`id, projectId, foreignId?, entityId, entity?, userId, user?, parentId?, parentComment?, content?,
gif?(GifData — GIPHY-only, see below), mentions[], upvotes[] (v6), downvotes[] (v6), reactionCounts, userReaction?, repliesCount,
metadata(jsonb), createdAt, updatedAt, deletedAt?, parentDeletedAt? (v6), userDeletedAt? (Reddit-style),
moderationStatus, moderatedAt?, moderatedById?, moderatedByType?, moderationReason?`
`include`: user | entity | space | parent

### GifData (comments + chat messages)
`id, url, gifUrl, gifPreviewUrl, altText, aspectRatio` — the shape the SDK's GIPHY picker sends.
**GIPHY-only:** `url`, `gifUrl` and `gifPreviewUrl` must each be an `https` address on `giphy.com` or
a subdomain (no credentials, no port); anything else is `400 <feature>/invalid-body`. Unknown keys are
dropped, `altText` defaults to `""`, `aspectRatio` is a decimal **string** (`"1.5"`). Readers' devices
fetch these addresses directly, which is why the server pins the host. A stored gif that fails the
check (rows older than the check) reads back as `gif: null`.

## User (public) / AuthUser / UserFull
UserFull: `id, projectId, foreignId?, role(admin|moderator|visitor), email?, name?, username?, avatar?,
avatarFileId?, bannerFileId?, avatarFile?, bannerFile?, bio?(≤300), birthdate?, location?(GeoJSON),
metadata(jsonb), secureMetadata(jsonb, never exposed in public), reputation, isVerified, isActive,
lastActive, createdAt, updatedAt, spaceReputation?`
- `spaceReputation?` (number): space-scoped reputation, present only when the request supplies
  `spaceReputationId` (v7.8.2 #6); absent for spaces the caller can't read.
- **User** (public) = UserFull minus `email, secureMetadata, isVerified, isActive, lastActive, updatedAt`
- **AuthUser** = UserFull minus `secureMetadata`, plus `suspensions[]{reason?, startDate, endDate?}`, `authMethods[]`, and the Agora flags `isOperator`,
  `isProjectOwner`, `isProjectAdmin`, `isSteward`, `settingsReadonly` (refused settings saves, role grants
  and the signal ledger)
- `GET /users/suggestions?query=` — username/name substring search, bare `User[]`.
- **Session response** (sign-in, and sign-up with auto-confirm) = `{ user: AuthUser, accessToken, refreshToken }`
- **Sign-up with email confirmation enabled** returns `{ status: "confirmation_required", email }` (`200`,
  no tokens): the user is created and the confirmation email sent, but no session exists until they
  confirm via the emailed link and then sign in. The same shape is returned for an already-registered
  email (GoTrue obfuscates it) to avoid email enumeration. The profile row is created lazily on first
  successful sign-in.

## Reaction
`id, projectId, targetType(entity|comment), targetId, userId, reactionType, createdAt, updatedAt, user?`
- ReactionType (9): `upvote(+1) downvote(-1) like(+1) love(+2) wow(+1) sad(0) angry(0) funny(+1) hug(+2)` (→ reputation)
- ReactionCounts: object with all 9 keys → number (a type with none is `0`)

## Space / SpaceDetailed
`id, projectId, shortId, slug?, name, description?, avatarFileId?, bannerFileId?, userId,
readingPermission(anyone|members), postingPermission(anyone|members|admins), requireJoinApproval,
readReceiptsEnabled(bool), visibility(public|unlisted|private, required, default "public"),
parentSpaceId?, depth, metadata(jsonb), createdAt, updatedAt, deletedAt?,
membersCount, childSpacesCount, isMember?, avatarFile?, bannerFile?`
SpaceDetailed adds: `memberPermissions?, parentSpace?(SpacePreview), childSpaces[](SpacePreview)`
- `GET /spaces` (list) search/sort/scope surface: `searchAny`/`searchName`/`searchSlug`/`searchDescription`
  (ILIKE), `sortBy`(newest|members|alphabetical), `memberOf`(caller's active memberships only),
  `include=files` (attaches `files[]` per space). Stays the standard `{ data, pagination }` envelope.
`visibility` (migration `0060`) is a discoverability axis distinct from `readingPermission`/
`postingPermission` — persisted + emitted on create/update/read this cycle. **No listing/discovery
filtering is applied yet** (an `unlisted`/`private` space is not currently hidden from any list) —
that's a future addition.
`readingPermission: "anyone"` = any *authenticated* user (the auth wall bars anonymous reads entirely).

## SpaceMember
`id, projectId, spaceId, userId, role(admin|moderator|member), status(pending|active|banned|rejected),
joinedAt, createdAt`
`joinedAt` restarts when a join request is approved or a ban is lifted.

## Rule
`id, projectId, spaceId, title, description?, order, lastApprovedBy?, createdAt, updatedAt`

## Conversation / ConversationPreview
`id, projectId, type(direct|group|space), name?, description?, spaceId?, createdById?, avatarFileId?,
lastMessageAt?, postingPermission(members|admins|null), metadata(jsonb), createdAt, updatedAt,
memberCount?, currentMember?, avatarFile?`
`avatarFile` is in the SDK's type and never sent.
A space has at most **one** live `type: "space"` conversation (unique index, migrations `0068` and `0075`). A deleted
conversation is never answered: its row stays, with `deleted_at` set, a column no response carries. A duplicate
from before that index has `spaceId: null` and `metadata.duplicateSpaceConversation`
(`{ spaceId, keptConversationId }`).
In a `space` conversation `postingPermission` is the space's rule at that moment (`admins`, else `members`), not a stored copy.
ConversationPreview always has `memberCount` and adds: `unreadCount, lastMessage?` (its `content`, and that of its `quotedMessage` / `parentMessage`, truncated to ≤100 codepoints; those two carry no `files`),
`otherMembers[]` (≤5 active non-self members as `{id, name, username, avatar}`; **empty for `space`
conversations**). Returned by `GET /chat/conversations` (list), `GET /chat/conversations/:id/preview`,
`POST /chat/conversations` (group create), and the `conversation:created` socket event.
`otherMembers` is in the SDK's `ConversationPreview`, and NOT attached to a plain `Conversation`
(`GET /chat/conversations/:id`, `PATCH`, `/direct`, a space's conversation). `currentMember` is on all of these
but omitted from the `conversation:created` sent when a conversation is created (client refills on the next list
fetch), which has `unreadCount: 0` and `lastMessage: null`; someone added to an existing group gets the same preview `/preview` would answer them.

## ConversationMember
`id, projectId, conversationId, userId, role(admin|member|null), lastReadAt?, mutedUntil?,
mutedForever?(bool), isActive, leftAt?, createdAt, updatedAt, user?`
In a `space` conversation `role` follows the person's role in the space (owner or admin → `admin`, everyone
else → `member`), and only people in the space are listed or counted.
`mutedUntil`/`mutedForever` (migration `0061`) are private to the member: present only on the viewer's **own**
row (`currentMember`, and their row in the member list), absent from everyone else's and from every event.
`user` is set in the member list, when adding someone and in `member:joined`, not on `currentMember` or when a
role is changed. Set the mute via `POST /chat/conversations/:id/mute`; a muted conversation sends that person no message push.

## ChatMessage
`id, localId?, projectId, conversationId, userId?, content?, gif?, mentions[], files?[], metadata(jsonb),
parentMessageId?, quotedMessageId?, threadReplyCount, reactionCounts(Record<string,number>),
userReactions[], editedAt?, userDeletedAt?, moderationStatus, moderatedAt?, moderatedById?,
moderatedByType?, moderationReason?, createdAt, updatedAt, user, quotedMessage?, parentMessage?, grants?, sendFailed?`
`grants` is never sent, even when asked for (`include=grants`), and `sendFailed` is the client's own. `files` is
sent whenever there are any. `/search/content` answers messages without `user`, `quotedMessage`, `parentMessage`,
`files` or the viewer's reactions.
`user` is the public User, null when the author's account is gone. `quotedMessage` and `parentMessage` are
ChatMessages one level deep (they carry `user` and `files`, not a quote or parent of their own), null when
there is none and when the message list would not show it to this viewer: a moderator-removed message is
null for everyone but project admins, one in a deleted conversation or space is null in the report view, and a deleted one has the same blanked shape as in the list.
A message its author deleted has `userDeletedAt` set and `content` and `gif` null, `mentions` `[]`, `metadata`
`{}` and no `files`, for everyone, its author included. The row keeps them all; only
`GET /reports/moderated` serves them, the files without their address (`Report.files`). A message its author deleted, one a moderator removed, and one in
a deleted chat or space never have `files`, for any viewer: they have moved to an address nobody is told.
`userReactions` is the viewer's own, and `[]` in socket events and webhooks. Built by
`hydrateMessages` (`apps/api/src/lib/chat-messages.ts`) for the list, send, edit, `lastMessage` and the report
view. The `moderat*` fields are set only on a removed message, which only project admins, stewards with a case
on it and those handling a report on it receive.

## Report
`id, projectId, spaceId?, targetId, targetType(entity|comment|message), reporterCount,
userReports[{ id, userId?, reason, details?, createdAt, snapshot? }], status(pending|on-hold|escalated|dismissed|actioned),
actionTaken?, target?, targetState?, files[{ id, type, mimeType?, size, width?, height? }], snapshot?, space?, createdAt, updatedAt, deletedAt?`, from `GET /reports/moderated`. One item is
one target's reports that are open together, or were handled together. `target` is the reported ChatMessage,
also when its author deleted it or a moderator removed it (then without `files`), with `content` and `gif` **as first reported**;
null for entities and comments, and when the message is gone. `files` (an Agora extension) are the message's, whatever
became of it, without an address: `GET /reports/:id/files/:fileId` gives the bytes. `[]` for entities and comments, and for a
settings-read-only login, whose `target` has no `files` either. `snapshot` is `{ content?, gif?, takenAt }`, the
words at filing: the first report's on the item, each person's own in `userReports`. `targetState` is
`{ edited, deleted, removed, gone, content?, gif? }`, what became of the message and its words now. None of them says
that the whole chat was deleted: its messages are kept, so `deleted` and `gone` stay false. `on-hold` and `escalated` are never set. An item also carries the fields of the
single report below, taken from its first report.
`POST /reports`, `/reports/pending` and `/reports/resolved` use the single report: `id, projectId, reporterId?,
targetType, targetId, spaceId?, reason, details?, resolvedAt?, resolvedById?, createdAt, author?, reporter?`.

## Follow
`id, projectId, followerId, followedId, createdAt`

## Connection (state machine)
Stored row implies: `id, projectId, requesterId, addresseeId, status(pending|connected|declined),
message?, createdAt, respondedAt?`. SDK status values: none | pending-sent | pending-received |
connected | declined-sent | declined-received. Connections pagination uses
`{ currentPage, totalPages, totalCount, hasNextPage, hasPreviousPage, limit }` (NOT the standard envelope).

## Collection
`id, projectId, userId, parentId?, name, entityCount, createdAt, updatedAt`
(+ a join table collection_entities: collectionId, entityId)

## File / Image
File: `id, projectId, userId?, entityId?, commentId?, chatMessageId?, spaceId?,
type(image|video|document|other), originalPath, originalSize, originalMimeType, position,
metadata(jsonb), image?(FileImage), createdAt, updatedAt`
FileImage: `fileId, originalWidth, originalHeight, variants(Record), processingStatus, processingError?,
format, quality, exifStripped, createdAt, updatedAt`
The row also has `relocation`, `relocated_at` (migration `0076`) and `relocation_missing_at` (`0077`), never served: where a
hidden chat message's stored objects are moving, when they had moved, and when the store turned out not to have them
(`apps/api/src/lib/chat-files.ts`). A moved file is served nowhere, not even with a post it was also attached to. The keys
of `variants` are the client's names; the stored objects are numbered (`v1`, `v2`, …).

## Mention
Union: `{type:"user", id, foreignId?, username}` | `{type:"space", id, slug}`

## AppNotification
Base: `id, userId, type, isRead, metadata(jsonb), createdAt`. `type` is one of 17 (system,
entity-comment, comment-reply, entity-mention, comment-mention, entity-upvote, comment-upvote,
entity-reaction, comment-reaction, 4× reaction-milestone, new-follow, connection-request,
connection-accepted, space-membership-approved). Each type has an `action` + typed `metadata`
shape (see `AppNotification.ts`). Store generically: `type` + `action` + jsonb `metadata`.

## Project
`id, clientId, name, integrations[]{id, projectId, name, data(jsonb), createdAt}, createdAt, updatedAt`

## PushDevice
`id, projectId, userId, platform(ios|android|web), token?(string — FCM/APNs device token; null for web),
subscription?({endpoint, keys:{p256dh, auth}} — Web Push subscription; null for native), createdAt, updatedAt`

## Notification preferences
`GET`/`PUT /push-notifications/preferences` both return/accept the same shape: `{ disabledTypes:
PushEventType[] }` — a per-user, per-project **opt-OUT** set (migration `0062`; empty/absent row =
all types enabled). `PUT` is a full-replace upsert; an unknown `PushEventType` value → `400`.
`PushEventType` (20 values, must match the SDK's `PUSH_EVENT_TYPES` order exactly): `entity-comment,
comment-reply, entity-mention, comment-mention, entity-upvote, comment-upvote, entity-reaction,
comment-reaction, entity-reaction-milestone-specific, entity-reaction-milestone-total,
comment-reaction-milestone-specific, comment-reaction-milestone-total, new-follow,
connection-request, connection-accepted, space-membership-approved, event-invite, event-updated,
event-cancelled, message`. Push dispatch (`lib/push/index.ts` `dispatchNotificationPush`) skips a
type present in the caller's `disabledTypes` before fanning out to devices.

## Event / EventRsvp / EventInvite
Event: `id, shortId, projectId, userId?, user?, title, description?, startTime, endTime?, timezone?,
type(online|physical|hybrid), url?, venueName?, address?, location?(GeoJSON Point), spaceId?, space?,
visibility(public|members|invite), status(active|cancelled), allowMaybe, guestListVisible, capacity?,
hostIds[], coverImageId?, files?[], rsvpCounts{going, maybe, not_going}, userRsvp?(going|maybe|not_going),
metadata(jsonb), createdAt, updatedAt, deletedAt?`
`include` (request via `?include=`): `user` | `userRsvp`. (`space`/`files` are base-shape fields the server populates when present — not requestable include tokens.)
EventRsvp: `id, eventId, userId, user?, status(going|maybe|not_going), createdAt, updatedAt`
EventInvite: `id, eventId, userId, user?, invitedAt, createdAt, updatedAt`

## SecurityEvent / SecurityActivity (Agora extension; project-admin only)
SecurityEvent: `id, occurredAt, type(one of 15, see MANIFEST → admin/security), outcome(success|failure),
profileId?(may name a deleted account), ip?, userAgent?, deviceId?(reserved, always null today),
identifier?(attempted email, lower-cased), service(api|secure-chat; only api today), detail(jsonb)`
SecurityActivity: `hour(start of the hour, UTC), profileId?, ip?, routeClass, isWrite, requests,
denied(401+403), notFound(404), rateLimited(429), errors(5xx)`. One row per hour + account + IP + route
class + read/write.

## SecurityFlag / SecurityDetectorStatus (Agora extension; project-admin only)
SecurityFlag: `id, source(ledger), rule, ruleTitle, severity(low|medium|high), status(open|dismissed|expired),
subjectType(ip|ip_range|profile|email|email_domain), subjectValue, count(at the last match), peakCount,
evidence(jsonb, fixed keys per rule), firstSeenAt, lastSeenAt, alerted(bool), alertSeverity?(when last alerted),
dismissedById?, dismissedAt?, suppressUntil?, note?, createdAt, updatedAt`. Absent values are `null`.
SecurityDetectorStatus: `lastStartedAt?, lastFinishedAt?, lastError?, rulesRun, rulesFailed, rowsCapped(rules that hit
the subject limit), running(bool), rules[{rule, title, state(on|off|unavailable),
reason?(disabled|ledger-too-young|retention-too-short)}], alerts{configured(bool), lastDelivery?{rule,
status(pending|sent|failed), attempts, lastError?, createdAt, sentAt?}}, ledger{recentRowsWithoutIp,
recentRowsWithPrivateIp}`. Only `reason` is left out when it doesn't apply; the others are `null`.
Settings (`GET` / `PATCH /settings/security`): `rules{<rule>: {enabled, severity, …the rule's numbers}},
publicMailDomains[](the project's additions), countExternalSignups(bool), alertCooldownMinutes,
alert{format(generic|slack|ntfy), configured(bool), host?, secretSet(bool), tokenSet(bool)}`.
