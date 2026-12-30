# Standard chat contract audit: SDK vs agora-server (space group chat tab)

- SDK (source of truth): `/Users/jenova/projects/jenova-marie/agora-sdk`, HEAD `a2d22eb6` (v2.1.1)
- Server: `/Users/jenova/projects/jenova-marie/agora-server`, HEAD `6549e93` (v0.23.0, clean tree)
- **Method: code reading only.** No test, build or server was run and nothing was reproduced at runtime. "Effect" is what the code implies.
- Upstream's public v7 docs (Sublay) were used as a third reference where the SDK alone does not settle intent. Marked "Upstream v7".

Path shorthand:

| Short | Full |
|---|---|
| `sdk/` | `/Users/jenova/projects/jenova-marie/agora-sdk/packages/core/src/` |
| `chat.ts`, `spaces.ts`, `reports.ts`, `steward.ts` | server `apps/api/src/routes/` |
| `socket.ts` | server `apps/api/src/realtime/socket.ts` |
| `shape.ts` | server `apps/api/src/lib/shape.ts` |
| `contract` | server `packages/contract/src/schemas.ts` |
| `schema/chat.ts` | server `packages/core/src/db/schema/chat.ts` |

## 1. Summary

26 mismatches: **2 critical, 5 high, 8 medium, 11 low.** The 8 reported items are all real. Two are wider than reported (5 delete, 6 reaction and edit), and one needs a correction (8, socket handshake: it recovers on the next token rotation).

| # | Severity | Mismatch | Reported before | Server-side fix |
|---|---|---|---|---|
| 1 | critical | `GET /spaces/:id/conversation` missing | yes | full |
| 2 | critical (security) | Leaving / removal / ban from a space does not end chat access | new | full |
| 3 | high | Reports refuse `targetType: "message"` | yes | full |
| 4 | high | Messages carry no `user`, `quotedMessage`, `parentMessage` | yes | full |
| 5 | high | Delete is hard by default; soft mode leaks fields | yes, wider | full, needs an owner decision |
| 6 | high | Reaction and edit responses incomplete | yes, wider | full |
| 7 | high | Space posting rule: seeded once, moderators refused | yes | **partial** |
| 8 | medium | Expired token at socket handshake is a dead end | yes, corrected | **partial** |
| 9 | medium | No `member:joined` on auto-join | yes | full |
| 10 | medium | `member:left` / `conversation:deleted` never reach the inbox | new | full |
| 11 | medium | No route to action a space chat report | new | full |
| 12 | medium | `quotedMessageId: null` / `parentMessageId: null` refused; targets unchecked | new | full |
| 13 | medium | Mark-as-read ignores `messageId` | new | full |
| 14 | medium | Conversation preview lacks `memberCount`; unread rules differ | new | full |
| 15 | medium | Message list lacks `oldestCreatedAt` / `newestCreatedAt` | new | full |
| 16-26 | low | see section 4 | new | mostly full |

Suggested order: 1, 2, 4 + 6 together (one hydrate helper), 7, 3 + 11 together, 5 (after the decision), 13, 9 + 10, 12, 14, 15, 8, then the low ones.

## 2. Critical and high

### 1. Space conversation route is missing (critical, CONFIRMED)

- **SDK** `sdk/hooks/chat/conversations/useFetchSpaceConversation.tsx:34-36`: `GET /${projectId}/spaces/${spaceId}/conversation`.
- **Server** has only `/chat/spaces/:spaceId/conversation`: `chat.ts:504`, mounted at `apps/api/src/routes/index.ts:48,50`. Nothing in `spaces.ts`.
- **Effect:** 404 `common/not-found`. The hook only calls `handleError`, so `conversation` stays null and the chat tab never opens.
- **Fix:** extract the handler from `chat.ts:504-545`, mount it also as `GET /spaces/:id/conversation`, keep the old path as an alias. Already queued in `UPSTREAM_SDK_TODO.md` ("Do first").

### 2. Leaving, removal or ban from a space does not end chat access (critical, NEW, security)

- **SDK** expects `member:left {conversationId, userId}` to drop the conversation: `sdk/context/chat-context.tsx:524-532`, roster `sdk/context/conversation-context.tsx:215-221`.
- **Server:** leave (`spaces.ts:364-373`), remove (`spaces.ts:440-456`) and ban (`spaces.ts:486-506`) never write `conversation_members`. Access checks look at that table alone: `requireMember` (`chat.ts:45-55`) and room join (`socket.ts:87-96`).
- **Effect:** a banned or departed person keeps reading, posting, receiving live messages and pushes, and stays in the roster. This includes members-only spaces.
- Also: an ordinary chat leave or remove (`chat.ts:246-253`, `:301-310`) does not evict live sockets from the room, so that device keeps receiving events until it reconnects.
- **Fix:**
  1. One helper, called by leave / remove / ban: set `is_active=false, left_at=now()` on the space conversation's row, emit `member:left` to the room and to that user's room, then `io.in(userRoom).socketsLeave(conversationRoom)`.
  2. Call the same eviction from the two chat routes.
  3. In `requireMember` and the socket join, for `type === "space"` also require an active space membership (or ownership). This covers rows that are already stale; without it, a data cleanup is needed.
- Rejoining already works: the get-or-create route reactivates the row (`chat.ts:535-537`).

### 3. Reports refuse chat messages (high, CONFIRMED)

- **SDK** `sdk/hooks/reports/useCreateReport.tsx:6,31-40,64-72,101-112`: `POST /reports` with `{targetId, targetType: "message", reason, details}` and no `spaceId`. Documented there: the server resolves the conversation, the reporter must be a member, and may not report their own message.
- **Server** `contract:271-277`: `targetType: z.enum(["entity", "comment"])`, so 400. `reports.ts:44-57` takes `spaceId` only from the body.
- The old `POST /chat/.../messages/:id/report` (`chat.ts:489-498`) is no longer called by the SDK. It stores no `spaceId`, and does not check that the message is in the conversation.
- **Effect:** "Report message" always fails. Merely widening the enum is not enough: with `spaceId` null the report never reaches the space's moderators.
- **Fix:** add `"message"`; for it, load message -> conversation, require active membership (403 `chat/not-a-member`), refuse own message, and store the conversation's `spaceId`, ignoring any in the body. The DB enum already has `message` (migration 0006).
- **Tests that pin the old behaviour and must change:** `packages/contract/src/schemas.test.ts:80-81`, `apps/api/src/lib/validation-extra.test.ts:67`.
- Upstream v7 also answers a repeat report by the same user with `report/already-reported`; the server inserts a duplicate. Optional.

### 4. Messages carry no author, quote or parent (high, CONFIRMED)

- **SDK** `sdk/interfaces/models/ChatMessage.ts:61-67`: `user: User | null` is required; `quotedMessage?` and `parentMessage?` are one level deep. The optimistic message has `user` (`sdk/hooks/chat/messages/useSendMessage.tsx:95`), and `upsertMessage` replaces the whole object (`sdk/store/slices/chatSlice.ts:403-431`).
- **Server** `shapeChatMessage` accepts `opts.user` (`shape.ts:580,606`), but no chat route passes it: list `chat.ts:358-361`, send `chat.ts:409`, edit `chat.ts:445`, preview `chat.ts:89`. Quote and parent are never populated anywhere.
- **Effect:** no name or avatar on any message. Your own message shows your name, then loses it when the server confirms. A quote of a message that is not loaded cannot render.
- **Fix:** one `hydrateMessages(projectId, rows, viewerId)` helper that batch-loads users, reactions, files, and quoted / parent rows one level deep. Use it in list, send (response and socket event), edit and preview. Load quoted / parent rows **only from the same conversation**, and blank deleted or removed ones (see 12: a foreign id can be stored today).
- `userReactions` is per viewer: keep it `[]` in anything broadcast.

### 5. Delete semantics (high, CONFIRMED, with an extra leak)

- **SDK** treats a delete as a tombstone: `sdk/context/chat-context.tsx:376-391`; `chatSlice.ts:481-502` ("Matches server behavior (Reddit-style placeholder)"), which sets `mentions: [], metadata: {}, files: undefined`; `useDeleteMessage.tsx:26-27`.
- **Server** `chat.ts:447-467`: `CONTENT_DELETE_MODE` defaults to `hard` (`packages/core/src/lib/env.ts:116`; `docker-compose.yml:43`, `docker-compose.prod.yml:61`), which deletes the row.
- **Effect in hard mode:**
  - "Message deleted" shows live, then vanishes on reload.
  - `parent_message_id` / `quoted_message_id` are `ON DELETE SET NULL` (`schema/chat.ts:63-64`), and the main list is `parent_message_id is null` (`chat.ts:340`). **So deleting a thread's first message moves all its replies into the main chat.**
  - Deleting a reply never lowers the parent's `thread_reply_count`: the trigger is insert-only (`drizzle/0002_triggers.sql:134-147`).
- **Effect in soft mode (not reported before):** only `content` and `gif` are blanked (`shape.ts:586-589`). `mentions`, `metadata` and files (`chat.ts:357-360`) of a deleted message are still served, and the stored content is never cleared.
- **Fix:** for chat, always keep the row, and scrub it: `content`, `gif`, `mentions`, `metadata` cleared, files and media deleted, `user_deleted_at` set. Blank the same fields in `shapeChatMessage`. This matches Upstream v7 exactly.
- **Needs an owner decision:** hard delete is a stated privacy posture (`docs/PRIVACY-POSTURE.md:146`). A scrubbed tombstone keeps the words and media out of the database, but keeps who posted and when. Note it there.
- Rows already hard-deleted, and replies already promoted, cannot be recovered.

### 6. Reaction and edit responses are incomplete (high, CONFIRMED, wider)

**Reaction**
- **SDK** `sdk/hooks/chat/messages/useToggleReaction.tsx:45-63` reads `{ reactionCounts, userReactions, delta }`.
- **Server** `chat.ts:487`: `return c.json({ reactionCounts })`.
- **Effect:** `updateReactions` treats any `delta !== 1` as a removal (`chatSlice.ts:540-549`). The socket event adds the highlight, then the REST reply (`delta` undefined) removes it. The count is right; your own highlight is wrong until reload. The hook's returned `userReactions` is undefined.
- **Fix:** return `{ reactionCounts, userReactions, delta }`, re-querying `userReactions` after the toggle.

**Edit**
- **SDK** `useEditMessage.tsx:41-42` upserts the response as the whole message.
- **Server** `chat.ts:445`: `shapeChatMessage(row!)`, so `userReactions: []`, no `user`, no `files`.
- **Effect:** editing your message removes its attachments, your reaction highlights and (once 4 is fixed) your name, until reload.
- **Fix:** the same `hydrateMessages` helper.
- Also: a deleted or removed message can still be edited (`chat.ts:425-440`). Refuse it, as Upstream v7 does.

### 7. Space posting rule (high, CONFIRMED; partly client-side)

- **Server:**
  - `postingPermission` is seeded only at creation (`chat.ts:527-532`). `PATCH /spaces/:id` (`spaces.ts:270-320`) never updates the conversation or emits `conversation:updated`.
  - Posting requires `member.role === "admin"` (`chat.ts:367`), while moderators are stored as `"member"` (`chat.ts:522`).
  - The conflict clause never updates `role` (`chat.ts:537`), so later promotions and demotions do not carry over. **A demoted admin keeps chat admin powers.**
- The space's own rule lets moderators post: `apps/api/src/lib/space-access.ts` `assertCanPostInSpace`, and `spaces.ts:399`, which feeds the SDK's `memberPermissions.canPost`.
- **Effect:** in an admins-only space a moderator sees a composer and gets 403 `chat/posting-restricted`. Switching an existing space to or from admins-only does nothing to its chat.
- **Fix:**
  1. For `type === "space"`, decide at post time with `assertCanPostInSpace(c, convo.spaceId)` instead of `member.role`. Its `"anyone"` branch is still behind `requireMember`, so it stays safe.
  2. On space PATCH, sync `conversations.posting_permission` and emit `conversation:updated`.
  3. Derive space-chat admin powers from the live space role, or refresh `role` on conflict and on role change.
- **Not fixable server-side:** `ConversationMemberRole` is `"admin" | "member"` (`sdk/interfaces/models/ConversationMember.ts:3`), so `currentMember.role` cannot say "moderator". Do not map moderators to `"admin"`: that grants delete-conversation and member management. The app must gate the composer on the space's `memberPermissions.canPost`. Upstream v7 returns `role: null` for space chats for this reason, and the SDK type allows it.
- The SDK's `conversation:updated` is `Partial<Conversation> & { id }` (`sdk/types/socket.ts:79`), so step 2 can carry `postingPermission` live. Today's emit sends only `{id, name, description}` (`chat.ts:235`).

## 3. Medium

### 8. Expired token at socket handshake (medium, CORRECTED; not fully fixable server-side)

- **Server** `socket.ts:124-148`: an expired or invalid token gives `next(new Error("unauthorized"))`. socket.io-client 4.8.3 destroys the socket on `CONNECT_ERROR` and does not reconnect by itself.
- **SDK** has no `connect_error` handler. **But it is not a permanent dead end:** when `accessToken` rotates, the effect at `sdk/context/chat-context.tsx:572-582` sets the new auth and reconnects.
- The gap: rotation is driven only by HTTP requests (`sdk/config/authGate.ts`; TTL 1800 s, `env.ts:28`). A phone sitting on an open chat that reconnects with an expired token stays deaf until something makes a request.
- **Second problem, purely server-side:** the `catch` turns every failure, including a database error in `resolveDbFor` or `hasActiveSuspension`, into `unauthorized` (`socket.ts:145-147`). A client with a **valid** token is then stuck until its next rotation, up to 30 minutes.
- **Server fix:** for internal errors, close the transport (`socket.conn.close()`, after a short delay) instead of calling `next(err)`, so the client's manager reconnects by itself. The delay matters: each transport open resets the client's backoff, so an immediate close loops about once a second. Keep `next(err)` for bad signatures and suspensions. The same treatment for expired tokens lets the client pick up a token that has since rotated.
- **Needs the SDK:** nothing on the server can make the client refresh its token. That takes a `connect_error` handler that refreshes and reconnects.

### 9. No `member:joined` on auto-join (medium, CONFIRMED)

- **SDK** `sdk/context/conversation-context.tsx:202-229`, `sdk/types/socket.ts:71-74`: `{conversationId, member}`, with `member.user` used for the roster.
- **Server** emits it only from add-member (`chat.ts:298`); the auto-join (`chat.ts:534-537`) emits nothing.
- **Effect:** open rosters and names do not update when someone opens the chat for the first time.
- **Fix:** emit it with `user`, only when the row was inserted or reactivated, not on every open. Strip mute fields (see 18).

### 10. Inbox-level events reach only the open room (medium, NEW)

- **SDK** handles `member:left` and `conversation:deleted` at ChatProvider level, for conversations that are not open: `chat-context.tsx:524-539`.
- **Server** emits both only to the conversation room: `chat.ts:243,251,308`, `socket.ts:184-190`.
- **Effect:** someone removed while the chat is closed keeps it in the list until refresh.
- **Fix:** also emit to the affected users' own rooms (`member:left`: that user; `conversation:deleted`: all active members, read before the delete). Use one chained `io.to(a).to(b)` emit so nobody gets it twice.

### 11. Moderators cannot act on a chat report (medium, NEW)

- **SDK** `useHandleSpaceChatReport.tsx:63-73`: `PATCH /spaces/:spaceId/chat/reports/:reportId`, body `{messageId, actions: ["remove-message" | "ban-user" | "dismiss"], summary, userId, reason, actingUserId}`, response `{message, code}`.
- **Server:** no such route (404; queued in `UPSTREAM_SDK_TODO.md`, "Space moderation").
- **Effect:** once 3 is fixed, reports arrive and no space moderator can act on them. The only path that removes a message and emits `message:removed` is steward escalation (`steward.ts:273-290`).
- **Fix:** add the route: space admin / moderator only; report looked up by id **and** space; message id taken from the report, not trusted from the body; set the moderation fields; emit `message:removed`; ban through the helper in 2.
- Related:
  - `PATCH /reports/:id/resolve` (`reports.ts:102-112`) closes a message report without touching the message.
  - `loadReportParticipants` (`shape.ts:383-404`) does not load message authors.
  - `GET /reports/moderated` ignores the SDK's `spaceId / targetType / status / sortBy` and returns a different row shape (`useFetchModeratedReports.tsx`).
  - Outside this tab: `/spaces/:id/reports/comment|entity/:x` gets a **report** id from the SDK, and the server reads it as a comment / entity id (`spaces.ts:622-635`).

### 12. Null ids refused; quote and parent targets unchecked (medium, NEW)

- **SDK** `useSendMessage.tsx:24-25,130-131` types both as nullable and sends an explicit null in JSON.
- **Server** `contract:478-479`: `z.string().uuid().optional()` refuses null, so 400 and the send fails. It works only if the caller leaves the field undefined.
- Neither path checks that the parent or quoted message is in this conversation (`chat.ts:398-402`). The multipart path skips the schema (`chat.ts:373-391`): content length is unchecked, and a malformed id becomes a 500.
- **Fix:** `.nullish()` on both; look the ids up in this conversation (400 `chat/invalid-parent` / `chat/invalid-quote`, as Upstream v7); run the multipart body through the same schema, allowing files-only.

### 13. Mark-as-read ignores the message (medium, NEW)

- **SDK** `useMarkConversationAsRead.tsx:12-16,32-35` posts `{ messageId }`; `lastReadAt` should become that message's `createdAt`.
- **Server** `chat.ts:254-260` ignores the body and stores `now()`.
- **Effect:** a message that arrived but was not yet loaded is marked read unseen.
- **Fix:** look the message up in this conversation and set `greatest(last_read_at, created_at)` in SQL. Use the column, not the client's millisecond value, or the message itself stays unread. Keep `now()` when no id is sent: `chat-depth.test.ts` posts with no body.

### 14. Conversation preview (medium, NEW)

- **SDK** `sdk/interfaces/models/Conversation.ts:23,37` has `memberCount`. ChatProvider fetches a preview when a message arrives for a conversation not in its list (`chat-context.tsx:348-355`), and `insertConversationPreview` overwrites the stored conversation (`chatSlice.ts:273-281`).
- **Server** `chat.ts:70-93`, `shape.ts:543-559` omit `memberCount`.
- **Effect:** an open space chat loses its member count after the first live message.
- Unread rules disagree inside the server: the preview counts own and deleted messages (`chat.ts:73-74`), `GET /unread-count` excludes them (`chat.ts:199-213`), and neither excludes removed ones. `lastMessage` can be a removed message (`chat.ts:71-72`).
- **Fix:** add `memberCount`; share one predicate: not own, not deleted, not removed. Upstream documents that thread replies do not count either (its v8 docs; v7 is silent).

### 15. List response lacks its cursors (medium, NEW)

- **SDK** `useFetchManyChatMessages.tsx:44-55` types `oldestCreatedAt` / `newestCreatedAt`; `useFetchManyChatMessagesWrapper.tsx:84-89,122` uses the first as its cursor.
- **Server** `chat.ts:362`: `{ messages, hasMore }`.
- **Effect:** `loadMore` in the wrapper hook does nothing. ConversationProvider's own paging does not need these fields, so the tab is affected only if it uses the wrapper.
- **Fix:** add both, null on an empty page.

## 4. Low

| # | Mismatch | Server | Effect | Fix |
|---|---|---|---|---|
| 16 | `filters[hasReplies]` (`useFetchManyChatMessages.tsx:109`) | ignored | filter does nothing | add the condition |
| 17 | `include=grants` zero-filled summary (`ChatMessage.ts:30-50`) and `message:grant` (`types/socket.ts:44-57`) | neither exists | `grants` undefined. Files are always sent, though opt-in: harmless | zero-fill; the event waits for the grants feature |
| 18 | `mutedUntil` / `mutedForever` on the viewer's own row only (`ConversationMember.ts:12-19`) | sent for everyone (`shape.ts:569-570`; `chat.ts:285,297,319`) | **privacy: anyone sees who muted the chat** | include only for the caller's row; never in events |
| 19 | Change-role response replaces the member (`useConversationMembers.tsx:146-155`) | no `user` (`chat.ts:319`) | name disappears | load the user |
| 20 | One chat per space | no unique index (`schema/chat.ts:29-34`), select-then-insert (`chat.ts:525-532`); `POST /chat/conversations` accepts `type: "space"` with any `spaceId` (`chat.ts:156-163`, `contract:450-457`); deleted spaces not filtered (`chat.ts:509-510`) | two first openers can split the chat; **any user can plant a space's chat and be its admin** | partial unique index + `onConflictDoNothing` + reselect (existing duplicates must be merged first); drop `"space"` from the create schema; filter `deletedAt` |
| 21 | Reaction edge cases | message not checked against the conversation (`chat.ts:470-484`); concurrent double toggle hits the unique index; emoji goes into a raw array literal (`chat.ts:483`) | 500s; a member of one chat can react in another | scope the lookup; `onConflictDoNothing`; use `array[${emoji}]::text[]`; accept one grapheme only |
| 22 | 403 `{code: "user/suspended", reason, endDate}` (`errors/SuspendedError.ts:12`, `config/useAxiosPrivate.ts:91-99`) | `auth/suspended`, no extra fields (`packages/core/src/middleware/auth.ts:57`; the envelope in `app.ts` has no slot for them) | `SuspendedError` never thrown | emit the SDK's code and fields; queued in `UPSTREAM_SDK_TODO.md` |
| 23 | Millisecond cursors | `before` compares a microsecond column to a millisecond value (`chat.ts:341`); `after` truncates (`chat.ts:344`) | messages sharing a millisecond at a page edge can be skipped | store `created_at` at millisecond precision, or overlap one millisecond (the SDK upserts by id) |
| 24 | Socket hardening (not a contract break) | typing relay does not check membership (`socket.ts:168-175`); token `pid` not compared to `projectId` (`socket.ts:127-143`), though REST does (`auth.ts:115`) | typing can be injected into any chat whose id is known | check `socket.rooms.has(room)`; compare `pid` |
| 25 | `useUpdateConversation.tsx:6-12` sends `postingPermission`, `avatarFileId` | stripped; alone gives 400 (`contract:463-468`); group `metadata` dropped (`chat.ts:160-163`) | cannot be changed from the SDK | accept `postingPermission` for space chats, with a space-role check |
| 26 | Removed messages stay in place, marked removed (`chat-context.tsx:394-404`) | list omits them for all but project admins (`chat.ts:346-347`); moderator id and reason go to anyone who receives the message (`shape.ts:599-603`) | visible live, gone on reload; space moderators cannot review | omission matches Upstream v7, so leave it; send reason / moderator only to moderators |

## 5. What the server cannot resolve

1. **Refreshing an idle client's expired token (8).** Needs a `connect_error` handler in the SDK.
2. **Telling the UI that a moderator may post (7)** through `currentMember.role`. The type has no such value; use the space's `memberPermissions.canPost`.

SDK limitations seen along the way. These are not server bugs:

- **Reconnect catch-up is partial** (`conversation-context.tsx:69-84`): it fetches one page of up to 100 new top-level messages. Edits, deletes, reactions and thread replies made while offline are not recovered, nor anything past 100.
- Live thread replies go into the main bucket (`chatSlice.ts:120-122`); the UI must filter on `parentMessageId`.
- `updateReactions` looks only in the conversation bucket, not the thread bucket.
- A refused `join:conversation` is silent: the contract has no acknowledgement.
- `getSocketUrl()` uses the origin only (`sdk/config/runtime.ts:48-54`), so an API behind a path prefix cannot serve sockets.

## 6. Checked and matching

**REST**
- Message list: `limit` (SDK sends 50 or 100; server cap 100), `sort`, `parentId`, `before`, `after` (forced ascending), `{messages, hasMore}`, top-level only by default.
- Send: URL, JSON and multipart field names including `files`, empty-message rule, nullable `gif` / `mentions` / `metadata`.
- `localId`: echoed in the response and the socket event, for JSON and multipart (`chat.ts:409`, `shape.ts:610`).
- Mentions: user and space tokens both kept; names refreshed from the database, unknown ids dropped (`apps/api/src/lib/mentions.ts`).
- GIFs: GIPHY addresses only, a deliberate server restriction.
- Edit: URL, method, body fields, author only.
- Delete: URL, method, author only. (Upstream v7 also lets a group admin remove a message; the server does not.)
- Reaction: URL and `{ emoji }` body.
- Mark-as-read: URL and method.
- Members list: `{ data }` with `user`; `limit` is ignored and all are returned.
- Add, remove, leave and mute endpoints: paths and methods.
- Unread summary on ChatProvider mount: path and `{ totalUnread, unreadConversationCount }` (`chat.ts:199-213`).
- Preview: path.
- Space conversation body: `currentMember` and `memberCount` present.
- Expired token: 401, which the SDK refreshes and retries. Error envelope `{ error, code }`.
- `spaceReputation` parameters: accepted; they add nothing to messages until `user` is populated.

**Socket**
- URL and path: API origin plus default `/socket.io/`; the proxy routes it (`deploy/proxy/agora-routes.caddy:49-50`).
- Handshake: `auth.token` and `query.projectId` (`chat-context.tsx:297-301`, `socket.ts:126-127`).
- Client to server: `join:conversation`, `leave:conversation`, `typing:start`, `typing:stop`.
- Server to client, name and fields: `message:created` (apart from 4), `message:updated`, `message:deleted`, `message:reaction`, `message:removed`, `thread:reply_count`, `typing:*`, `member:joined` / `member:left` where emitted, `conversation:updated`, `conversation:deleted`, `conversation:created` (not sent for space chats, which is fine).
- `message:created` also goes to members' own rooms, once per socket. Rooms are rejoined after a reconnect. A live socket is not cut when its token expires.

## 7. Server docs that disagree with the SDK

**`docs/MANIFEST.md`**
- `:354` marks `/chat/spaces/:id/conversation` as done; the SDK calls `/spaces/:id/conversation`.
- `:353` marks the per-message report route as done; the SDK dropped it.
- `:422-435` `/reports` does not mention `message`, and calls `/reports/moderated` "not in the SDK", though `useFetchModeratedReports` exists.
- `:293-296` has no `/spaces/:id/chat/reports/:reportId`.
- `:348` omits `include`, `filters`, `oldestCreatedAt`, `newestCreatedAt`.
- `:579-596` (events) lacks `message:grant`; lists `notification:created`, which is not in the SDK's `ServerToClientEvents`.
- `:594`, `:618-623` say the stock SDK ignores `conversation:created` (it handles it now, `types/socket.ts:81-84`) and that the actor is excluded (the code includes them).
- `:606-608` do not say that read takes a `messageId`.

**`MODELS.md`**
- `:80-86` call `otherMembers` Agora-specific (the SDK has it); do not mention that previews lack `memberCount`.
- `:89-95` say mute is viewer-only (the server sends it for everyone) and that message push is not wired (it is, `chat.ts:415-418`).
- `:97-101` list `user`, `quotedMessage`, `parentMessage` as optional (never sent; `user` is required in the SDK); lack `grants`.

**Others**
- `UPSTREAM_SDK_TODO.md` covers 1, 11, 22 and the missing grants feature. It does not list any other item here.
- The comment at `chat.ts:463` ("clients drop the message from view either way") is wrong: the SDK keeps a placeholder.
- `CLAUDE.md:529-530` already requires socket event names identical to the SDK's types.

## 8. Test layout for chat

| Kind | Command | Database |
|---|---|---|
| Unit | `pnpm test` (`vitest run`) | none, dummy env |
| Integration | `pnpm test:integration` (`vitest run -c vitest.integration.config.ts`) | **real Postgres, `TEST_DATABASE_URL` required; throws if unset** |

- **Unit:** `apps/api/src/realtime/socket.test.ts`; `apps/api/src/lib/` `shape-extra`, `shape-preview`, `moderation-visibility`, `mute`, `mentions`, `validation`, `validation-extra` (`.test.ts`); `packages/contract/src/` `schemas.test.ts`, `gif.test.ts`.
- **Integration**, in `apps/api/test/integration/`: `chat-depth`, `chat-realtime`, `chat-messages-after`, `chat-preview`, `chat-moderation`, `chat-message-push`, `conversation-mute`, `realtime-suspension`, `notifications-realtime`, `reports`, `steward-channels`; helpers in `helpers.ts`.
- **How they run:** against a dedicated cloud test project. Global setup applies the migrations, each file makes its own project id, files run one at a time. Redis, Neo4j, Voyage and Anthropic are forced off. Realtime tests start a real HTTP server and use `socket.io-client`. If the disk fills: `TMPDIR="$HOME/.cache/agora-tmp"`.
- **Manual:** `apps/api/scripts/chat-e2e.mjs`.
- **Before calling work done** (`CLAUDE.md:50`): `pnpm -r typecheck` and `pnpm test`. Build the contract package first. `CLAUDE.md` also asks for integration tests of behaviour, and negative cases for security.
- **No coverage found for:** the space conversation's posting rule and moderators, space ban -> chat access, the reaction response body, message `user`, or edit keeping files and reactions. `sdk-conformance.test.ts` has no chat cases; it is the natural home for these.
- `chat-depth.test.ts` "soft-deletes a message" asserts only the event, so it passes in hard mode too. It does not protect the tombstone.

## Status after fix/chat-sdk-contract

Sections 1 to 8 describe the server at `6549e93` and are left as written. This section says what the branch changed.

| # | State | Commits |
|---|---|---|
| 1 | fixed | `c7771f6` |
| 2 | fixed | `0497ffe`, `dfcb26b` |
| 3 | fixed | `add6895`, `70cf46e` |
| 4 | fixed | `534fce0` |
| 5 | fixed, not as proposed: the row keeps its words for moderation review (owner's decision, 2026-12-29) and nothing serves them but `GET /reports/moderated` | `0d0a482`, `6de6620` |
| 6 | fixed | `534fce0`, `3c4f970` |
| 7 | fixed on the server; the composer needs the app (below) | `801f881`; admin rights `0497ffe` |
| 8 | server half fixed: a server error closes the transport and the client retries. Refreshing an expired token needs the SDK (below) | `23b86fb` |
| 9 | fixed | `0497ffe` |
| 10 | fixed | `member:left` `0497ffe`, `conversation:deleted` `801f881` |
| 11 | fixed for chat reports; the entity and comment routes are not (below) | `add6895`, `70cf46e` |
| 12 | fixed | `534fce0`; one level of replies `3c4f970` |
| 13 | fixed | `801f881`, `627690b` |
| 14 | fixed; thread replies are not unread either | `801f881`, `627690b` |
| 15 | fixed | `534fce0` |
| 16 | not fixed | |
| 17 | not fixed | |
| 18 | fixed, over RLS too | `0497ffe` (events), `801f881` |
| 19 | not fixed | |
| 20 | fixed | `c7771f6`, `b563474` |
| 21 | fixed | `534fce0`, `3c4f970` |
| 22 | not fixed | |
| 23 | not fixed | |
| 24 | fixed | `0497ffe` |
| 25 | not fixed | |
| 26 | not changed (below) | |

Found on the way and fixed: files could be attached to anyone's message, and capitals got past the ban rules
(`dfcb26b`); an edit could empty a message (`3c4f970`); conversation responses dropped the count and the caller's row,
and someone added to a group was not told (`627690b`); removed messages were readable over RLS (`6de6620`); a created
group's reply was not an inbox row, a steward's escalation left other reports open, and removing a message that is
gone answered success (`df7d89e`). Section 7's documentation errors are corrected.

Decided by the owner on 2026-12-30 and done: deleting a whole conversation is a soft delete (migration `0075`). It
erased the messages, a way round "kept for review". Everything is kept, the chat is open to nobody, and a new one can
take its place. With it, a send whose conversation was deleted meanwhile announces nothing, and the delete removes the
embeddings and queued text itself.

Decided by the owner on 2026-12-30 and done: the files of a deleted or removed message, and of a deleted chat, move to a
new address that nobody is told (migrations `0076`, `0077`, `apps/api/src/lib/chat-files.ts`). Nobody in the chat is shown
them any more. Decided the same day and done: whoever handles a report on the message sees them all the same, through the
API and without an address (`GET /reports/:id/files/:fileId`, admin app included). The chat of a deleted space is treated the same, and a file attached to something else as well
moves too; new uploads can't be attached to both. Neither store's move has run against a real bucket.

Decided by the owner on 2026-12-30, nothing more to build: **an edit keeps no history**, and the original is what the
report stored when it was filed, so words edited away before anyone reports leave nothing to review; **a report's
snapshot is kept as long as its report**, and so outlives the message and the author's account.

A deleted space's chat is closed as a deleted chat is, for project admins, stewards and search as well
(`isLiveConversation`). `match_content` still ranks an embedding left from a space deleted before the upgrade, and the
API drops it afterwards, so a project admin's search can return fewer results than asked for.

### Not fixed here

**Needs the owner's decision**

- **Reports on direct and group messages have no moderator view.** The report stores the words, no screen or route
  shows them. Who may read a private chat's words is a policy question.
- **Attached files are not in a report's snapshot.** The report view reads the live ones, so they go when the message row does.
- **Someone who was there may report any deleted message**, and a moderator who does reads its words through their own
  report. It follows from the decision to keep them; it is worth confirming.
- **When a space's only moderator is the one reported**, the report reaches project admins alone, and nobody is told.
- **No route restores a removed message**, and the SDK has no event for it.
- **Project admins find messages of any conversation in search**, direct ones included. Older than this branch.
- **26. Removed messages leave the list for everyone but project admins.** It matches upstream. A space's moderators can
  review one only through a report on it. The moderator's id and reason no longer reach members.

**SDK or app only: the server cannot resolve it**

- **8, the SDK half. Nothing refreshes an idle phone's expired token.** The SDK needs a `connect_error` handler that
  refreshes and reconnects.
- **7, the composer.** `currentMember.role` cannot say "moderator"; the app must read the space's
  `memberPermissions.canPost`.
- **`createGroup` should dispatch `insertConversationPreview`.** It prepends without a check, so when the creator's own
  `conversation:created` arrives first the group is listed twice and the admin role is lost.
- **`conversation:created` should refetch the unread summary.** Someone added to a group with unread messages has a
  total badge that misses them.
- **`message:deleted` does not update an open inbox's `lastMessage`**, so the old words stay there until a refetch.
  **Server half done 2026-12-30:** the event, and `message:removed`, went to the conversation's room only; for
  one of the newest messages (fewer than 5 newer) they now also go to the own room of everyone with access. What the row then shows is the client's part.
- **An edit does not reach an open inbox**, whose row keeps the old words until a refetch.
  **Server half done 2026-12-30:** `message:updated` now goes to the same people, by the same rule. Putting the new words in the
  row is the client's part.
- The limitations listed in section 5 stand.

**Server follow-ups**

- **Fixed 2026-12-30 (plan task 10): secure chat never checked that a token was minted for the project it is used
  on**, over REST or the socket. Now both do, with the API's own rule. What it was:
  `authWall`, which does, was mounted only in `apps/api/src/routes/index.ts`; `apps/secure-chat/src/app.ts` mounted
  `resolveProject` alone, and `secure-socket.ts` took the project from the query. Where one deployment hosts several
  projects, someone in one who knew a user's id in another could list their devices, use up their one-time keys and
  start a conversation with them. Existing chats stayed closed: those routes ask for membership.
- **Fixed 2026-12-30 (plan task 10): secure chat's typing events had no room check** (`secure:typing:start` /
  `stop`): anyone signed in who knew a conversation's id could show themselves typing in it.
- **Fixed 2026-12-30 (plan task 10): secure chat took any project's user and device ids** when creating a conversation
  or adding a member, so a Welcome could be pushed to a device in another project, and the answer told whether an id exists.
- **Soon: someone removed from a secure conversation keeps receiving its live events** (ciphertext, commits, typing)
  until their socket leaves or disconnects: nothing takes it out of the room. They can no longer send any, and
  encryption should keep new messages unreadable to them, but they still see who writes and when. Evict the person's sockets
  on removal and look again after a join, as standard chat does.
- **Secure chat's socket never resolves the project's own database** (`resolveDbFor`). With a registered DB resolver its
  suspension, membership and device lookups read the shared database: live delivery is off for such a project, and a
  suspension recorded only in the project's own database does not stop the socket from connecting (without Redis).
- **Secure chat's socket handshake still answers `unauthorized` for a server error**, as standard chat did before item 8.
- **During an outage a waiting client reconnects every few seconds, without growing pauses** (item 8): each opened
  connection resets its backoff.
- **None of this has run on a hosted Supabase database, or with Redis.**
- **A direct chat someone left can't be reopened.** `POST /chat/conversations/direct` answers it with their inactive row,
  and every other route then refuses them (`403 chat/not-a-member`). Reactivate the row there. Older than this branch.
- **Deleting an account leaves its open sockets in their rooms**, so they receive messages until they disconnect.
  Disconnect them in `/auth/confirm-account-deletion`. Older than this branch.
- **16. `filters[hasReplies]` is ignored.** Nothing in a space's chat uses it.
- **17. No `grants` and no `message:grant`.** Waits for the reputation grants feature.
- **19. The change-role response has no `user`**, so the name disappears until a refetch. Groups only now.
- **22. A suspension is `auth/suspended` without `reason` and `endDate`.** It touches every route, not only chat; queued
  in `UPSTREAM_SDK_TODO.md`.
- **23. Millisecond cursors can skip a message** that shares its millisecond with another at a page edge. Rare.
- **25. `postingPermission`, `avatarFileId` and a group's `metadata` are dropped.** In a space's chat the posting rule is
  the space's now, so what is left concerns groups.
- **A hard delete on Supabase can miss an old file with a `?` or `#` in its name** (`lib/storage-cleanup.ts` removes the key
  as recorded). New uploads have no such names.
- **Nothing records who opened a reported message's file** (`GET /reports/:id/files/:fileId`). The signal ledger (`0067`) does
  not fit as it is: its event types are a closed list of sign-in and account events, checked by the database, it promises
  not to hold which post, person or conversation was requested, and it goes after 180 days. It needs a moderation access log, or a new event
  type with a migration, its `DETAIL_KEYS`, the admin screen's list, and a new promise in SECURITY.
- **A reported file comes whole:** no range requests, so a video can't be skipped through and a cut-off read starts again.
- **Storage routes take any `entityId`, `commentId` or `spaceId` unchecked**, so a file can be attached to someone else's
  post. Only `chatMessageId` is checked. Outside chat, but the same hole.
- **The SDK's handle hooks for entity and comment reports answer success and do nothing.** They send the report's id
  where the route reads the content's id. Those routes also store no resolution, so a dismissal reads as `actioned`.
- **Entity and comment reports carry no space**, because the SDK sends none, so a space's moderators never get them. The
  server should take it from the content, as it does for messages. Their `target` is null in the list too.
- **Eviction has narrow gaps:** a chat first opened between the lookup and the commit; a process that dies, or loses the
  database's answer, between commit and eviction; Redis `socketsLeave` is not awaited. New requests are refused all the
  same, and a reconnect clears the room. Fan-out across replicas is not tested.
- **The send and delete race is narrowed, not closed.** A delete, of the message or of the whole chat, that lands while a send is being shaped can still be
  followed by the words: `message:created` then arrives after the delete event, in inboxes too.
  An edit has the same race (`message:updated` after the delete or removal), narrowed in the same way: the message is read again
  just before. Two edits close together can also arrive in the wrong order, the older last; a client can ignore an older
  `editedAt`. The complete fix, for both: hydrate first, then in a short transaction select the row `for share`, emit
  and commit; if it turns out deleted, hydrate again and send it blank. Don't hydrate inside the transaction, which
  would take a second pool connection.
- **Server and SDK together: an open inbox row whose message QUOTES a deleted one keeps the quoted words** until a
  refetch. The delete of the quoted message reaches inboxes only when it is recent, and the SDK blanks only the message
  itself, never `lastMessage.quotedMessage`.
- **Server and SDK together: the SDK's `message:removed` handler does not touch the inbox row.** The event now arrives
  there, but the removed words stay in the row until a refetch.
- **The moderated-reports list does not say that a message's whole chat was deleted.** `targetState` shows the message as
  kept. Saying so needs a new field and a line in the admin app.
- **An upload already running when its author is banned completes.** Access is checked before it.
- **Two edits at once can still empty a message**, one clearing the text and one the GIF. Only its author can.
- **`conversation:updated` goes to the room only**, so a closed chat keeps its old name or posting rule in the inbox.
- **The preview runs an extra query per inbox row** (up to 100). A cost, not a fault; batch it.
- **Groups keep no join history.** Someone removed and added back can report a message deleted while they were out. They
  get none of its words.
- **A project admin who is a plain space member is told `canPost: false` but may post**, in the feed as in chat. It errs
  towards hiding the composer.
- **A chat planted before `0068` that is a space's only one stays the space's.** It gives whoever planted it nothing,
  but whatever they wrote in it is there.
- **`0068` does not match the project when it asks who belongs to a space.** It only orders duplicates.
- **Reports whose message was gone before `0071` have no author or words**, so the own-message rule can't cover them.
- **A ban's `reason` is not stored.** There is no ban log.
- **Messages in search results have no `user`.**
- **A failed insert logs the database error at debug**, which can include the values. Debug is off in production.
- **The API's integration tests are not typechecked** (`apps/api/tsconfig.json` has `src` only). The storage fakes are
  complete now, but 32 type errors remain in seven files, mostly values that may be undefined. Fix them, then
  add a tsconfig for `test/` to the `typecheck` script.
- **The rollback tests for leaving do not assert that no `member:left` went out.** The code guarantees it.
