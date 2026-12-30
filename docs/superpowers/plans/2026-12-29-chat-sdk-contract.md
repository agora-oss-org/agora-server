# Standard chat: serve what the SDK asks for

> For agentic workers: use superpowers:subagent-driven-development, task by task.

**Goal:** a space's group chat works from the Agora SDK's standard chat hooks, unchanged.
**Spec:** `docs/superpowers/specs/2026-12-29-chat-sdk-contract-audit.md` (the audit; its numbered
mismatches are the requirements, its file:line references the starting points). Owner's rule
(Jenova, 2026-12-29): the SDK is the source of truth; where the two disagree the server has the bug.
The SDK source is at `/Users/jenova/projects/jenova-marie/agora-sdk/packages/core/src`, read-only.
**Stack:** Hono, Drizzle, Postgres, socket.io, zod contract package, vitest.

## Global Constraints

- This repo's `CLAUDE.md` binds every task: security first (every new or changed path gets
  `requireAuth`, ownership, space access and moderation visibility; fail closed), zod at the
  boundary, parameterized SQL, logs with a message only at info/error.
- Tests in the same change: unit tests for pure logic, integration tests for handlers and gates,
  negative cases for anything security-relevant.
- Definition of done per task: `pnpm -r typecheck`, `pnpm test`, and the task's integration files
  pass. Integration tests run against the throwaway local database, never any other:
  `TMPDIR="$HOME/.cache/agora-tmp" TEST_DATABASE_URL="postgresql://postgres:chatfix-local-only@127.0.0.1:55433/postgres" pnpm --filter @agora/api exec vitest run -c vitest.integration.config.ts <files>`.
  Build the contract package first when its schemas change (`pnpm -r build`).
- An existing path the server already serves stays served (older clients): add the SDK's path or
  field, do not remove the old one, unless the audit says the old behaviour is itself the bug.
- Schema changes are a new migration file, never an edit to an applied one.
- `docs/MANIFEST.md`, `docs/MODELS.md` and `CHANGELOG.md` (`[Unreleased]`) change in the same commit
  as the behaviour they describe.
- Commit per task on `fix/chat-sdk-contract`. Never push, never merge. Stage named paths.
- Do not touch the SDK repo.

## Review Focus

- Someone who left, was removed or was banned from a space reads, posts, joins the room or
  receives a live event in its chat (Task 2).
- A non-member of a members-only space opens, or creates, that space's conversation (Task 1).
- A member of one conversation reacts to, quotes or replies to a message of another (Task 3).
- A report on a chat message reaches the space's moderators and nobody else (Task 4).
- Another member's mute state appears in any response or event (Task 5).

## Task 1: the space conversation at the SDK's path, and one chat per space (audit 1, 20)

- `GET /:projectId/spaces/:spaceId/conversation` answers what `/chat/spaces/:spaceId/conversation`
  answers (one handler, both paths), with the same gates; a deleted space is not found.
- One conversation per space: a unique index (new migration), an insert that survives two first
  openers at once, and `POST /chat/conversations` refuses `type: "space"`.
- Integration tests: both paths; non-member 403; two concurrent first reads give one conversation;
  create-with-type-space refused.

## Task 2: chat access follows space membership (audit 2, 9, 24)

- One helper ends a person's access to a space's conversation (row inactive, `member:left` to the
  room and to the person, their sockets leave the room), called from space leave, remove and ban,
  and from the two chat leave/remove routes.
- `requireMember` and the socket's room join also require active space membership or ownership
  for a `type: "space"` conversation, so stale rows grant nothing.
- `member:joined` is emitted when the space-conversation read first adds someone.
- A `type: "space"` conversation with no `spaceId` (a duplicate detached by Task 1's migration)
  grants access to nobody through the chat routes or the socket.
- A space's conversation can be deleted or updated only by the space's owner or admins, never by
  whoever happened to open it first (`DELETE` / `PATCH /chat/conversations/:id`).
- Socket hardening: typing is relayed only from a socket in that room; the token's project is
  compared with the handshake's.
- Integration tests, negatives first: after leave, after remove and after ban, the REST list, send
  and reaction are refused, `join:conversation` is refused, and no live event arrives; rejoining
  restores access.

## Task 3: what a message looks like (audit 4, 6, 12, 15, 21)

- Messages carry `user`, and one level of `quotedMessage` and `parentMessage`, in list, send, edit
  and socket payloads, shaped as the SDK's models expect.
- The edit response keeps files and the caller's `userReactions`; the reaction toggle answers what
  the SDK's `useToggleReaction` reads (see the audit), scoped to the conversation, safe under a
  concurrent double toggle, with the emoji parameterized.
- Explicit `null` for `quotedMessageId` / `parentMessageId` is accepted; a quote or parent must be
  a message of the same conversation.
- The list response carries the cursor fields the SDK reads.
- Unit tests for the shapers; integration tests including the cross-conversation negatives.

## Task 4: reporting a chat message (audit 3, 11)

- `POST /reports` accepts `targetType: "message"` as the SDK sends it, stores the space, and only a
  member who can see the message can report it. The two unit tests that pin the old rule change.
- The route the SDK's `useHandleSpaceChatReport` calls exists, for the space's moderators only.
- Integration tests: a member reports; a non-member cannot; a moderator sees and acts; a plain
  member cannot.

## Task 5: posting rule, privacy and the smaller mismatches (audit 7, 10, 13, 14, 18)

- A space's moderators may post in its admins-only chat, and the chat's posting rule follows the
  space's when the space's changes.
- `mutedUntil` / `mutedForever` only on the caller's own member row, never in events.
- Mark-as-read honours `messageId`; previews carry `memberCount`; removal and deletion events
  reach a member's own room as the SDK's inbox handlers expect.
- Tests for each, with the mute negative.

## Task 6: deleting a message (audit 5)

Decided by Jenova, 2026-12-29: "I want soft delete, so if a user is inappropriate their words can
be reviewed later. we are changing the server's privacy first for public chat." Standard chat is
the public chat; secure chat is not touched.

- A standard chat message's delete is ALWAYS soft, whatever `CONTENT_DELETE_MODE` says: the row
  stays with its content, gif, mentions, metadata and files as stored, and `user_deleted_at` set.
  Posts and comments keep following the setting.
- Nothing of a deleted message is served through the ordinary chat routes or socket events, to
  anyone, its author included: `content` and `gif` null, `mentions` empty, `metadata` empty, no
  files. The audit found soft mode still serving mentions, metadata and files; that is a leak to
  close. The row keeps its place, so replies and quotes keep theirs (a quote of a deleted message
  shows the same blanked shape).
- The stored words are for review: a moderator handling a report on the message (Task 4's route)
  sees the original content even after its author deleted it. No other route serves it. A project
  operator can read the row in the database.
- `docs/PRIVACY-POSTURE.md` says so plainly: deleting a standard chat message hides it and does
  not erase it; it is kept for moderation review, for exactly as long as a message that was not deleted is
  kept (Jenova, 2026-12-29): no separate retention rule, and whatever later removes old messages
  removes deleted ones with them. `SECURITY.md` if it states the old rule.
- Integration tests: after a delete the list, a quote of it and the socket event carry none of the
  content, mentions, metadata or files, for the author and for another member; the row still
  holds the content; a moderator's report view shows it; a plain member's does not.

## Task 7: record and check

- `docs/MANIFEST.md` and `docs/MODELS.md` corrected where the audit's section 7 says they disagree
  with the SDK; `CHANGELOG.md` complete; the audit's unfixed items (16, 17, 19, 22, 23, 25, 26, and
  the two the server cannot resolve) listed in a "Not fixed here" section of the audit file.
- `pnpm -r typecheck`, `pnpm test`, the full chat, spaces and reports integration files.

## Tasks 8 to 10: decided by Jenova, 2026-12-30

Her answers to the audit's "Needs the owner's decision" list: (1) deleting a whole chat is a soft
delete; (2) an edit keeps no history: the original is what the report stored at report time, which
is already built; (3) a deleted message's files move to a new address; (4) fix secure chat's
missing project check; (5) a report's snapshot is kept as long as the report.

For these tasks the integration database is `chatfix_merged`, not `postgres` (which ran the old
migration numbers):
`TMPDIR="$HOME/.cache/agora-tmp" TEST_DATABASE_URL="postgresql://postgres:chatfix-local-only@127.0.0.1:55433/chatfix_merged" pnpm --filter @agora/api exec vitest run -c vitest.integration.config.ts <files>`.
New migrations start at `0075`, with a journal `when` later than `0074`'s and not in the future
(`src/migration-journal.test.ts` checks).

## Task 8: deleting a whole conversation is a soft delete

- `DELETE` on a standard chat conversation no longer deletes the row. It sets `deleted_at` on the
  conversation (new column, migration `0075`); every message, reaction, member row, file and
  report stays as stored. Who may delete does not change.
- A deleted conversation is open to nobody, on every path, exactly as a conversation that does not
  exist: the one access rule (`findConversationAccess`) and its SQL twin (`space_chat_open_to`, RLS
  policies on conversations, members, messages, reactions), the inbox and unread summary, previews,
  search and `match_content`, embeddings, push, socket room joins and live events. Answers are the
  same ones a missing conversation gives today (no new error code that tells a deleted chat from a
  missing one). The room is emptied and `conversation:deleted` is announced as today.
- A new conversation can replace it: `conversations_space_unique` and the direct-chat lookup count
  only rows with `deleted_at` null, so a space's Chat opens a fresh conversation and a direct chat
  between the same two people starts a new one. The deleted one never comes back; no route
  restores it.
- Review of its words works as for a deleted message: a moderator handling a report on one of its
  messages still sees the report's snapshot; a report filed before the deletion stays in the
  space's list. Nobody can file a new report on a message of a deleted conversation.
- Account deletion and space deletion keep doing what they do today.
- Also close the audit follow-up "A send can still announce its words when the whole conversation
  was deleted meanwhile": no broadcast, no push and no embedding for a send whose conversation
  turns out deleted.
- `deleteConversation` in `lib/conversation-membership.ts` is the one place; one transaction.
- Kept for as long as other messages are kept (Jenova, 2026-12-29): no retention job.
- Docs in the same commit: `docs/PRIVACY-POSTURE.md` (deleting a chat hides it and does not erase
  it), `SECURITY.md` if it states the old rule, MANIFEST, MODELS, CHANGELOG, and the audit's
  status section.
- Integration tests: after the delete every member, the creator and a space admin get the
  not-found answer on read, send, react, edit, mark-read, search and socket join; the rows still
  hold the content; a direct SQL read as a member (RLS) returns nothing; the space opens a new
  conversation with none of the old messages; an open report on an old message is still listed
  and handled with its snapshot; a new report on an old message is refused; `migration-upgrade`
  still passes.

## Task 9: a deleted message's files move to a new address

- The bucket is public-read, so a file's address is its only lock. When a standard chat message is
  deleted by its author, removed by a moderator, or its conversation is deleted (Task 8), each of
  its stored files (the original and every variant) moves to a new key that cannot be derived from
  the old one or from anything a client was ever sent (at least 128 bits from `crypto`), the old
  object is gone, and the `files` row points at the new key. The new address is never served by
  any route or event.
- `StorageProvider` gains a move (`lib/storage/provider.ts`, both the S3 and Supabase providers,
  and the test fake): copy then remove, or the store's own move.
- The row is the record of what has moved. A failure leaves the file where it was, logs an error
  with a message only, and is picked up again: one function relocates every file of a deleted
  message or conversation that has not moved yet, safe to run twice, called after the delete
  commits and again from a place that runs without a request (name it in the docs). The delete
  itself never fails or waits because storage is slow.
- A conversation with many files is moved in bounded batches, not one unbounded burst.
- Posts and comments are not touched.
- Docs: PRIVACY-POSTURE (the file leaves its address; a CDN or a reader who already fetched it may
  hold a copy), MANIFEST or MODELS where storage is described, CHANGELOG, the audit's status.
- Tests: unit tests for the key (no part of the old key or ids in it) and for move on each
  provider with a mocked client; integration: after a message delete the old key is removed from
  the fake store and the row has the new one; nothing in the list, a quote, an event or the report
  view carries either address; a failed move is retried by the second run and moves once; deleting
  a conversation moves its messages' files.

## Task 10: secure chat checks the token's project, and typing checks the room

- Every secure-chat REST route and the secure socket's handshake refuse a token that was not
  minted for the project the request names, the way `authWall` does for the API
  (`apps/api/src/routes/index.ts`). Reuse that code; do not write a second rule. The socket takes
  its project from the verified token's claim or refuses when the query disagrees.
- `secure:typing:start` / `stop` are ignored unless the socket is a member of that conversation.
- Negative tests for each: a valid token of project A against project B on a REST route (listing a
  user's devices, claiming one-time keys, starting a conversation) and on the handshake; typing in
  a conversation the socket is not in reaches nobody. Secure chat has unit tests only today: add
  what its setup allows and say in the report what stays unrun.
- No change to what secure chat stores or encrypts.
- Docs: SECURITY.md if it describes secure chat's auth, CHANGELOG under Security, the audit's
  status. Also add to CHANGELOG's upgrade notes for this release: stop the API while the
  migrations run (migrating while the old API serves chat can deadlock; it fails safely and can be
  rerun). And record decisions (2) and (5) above in PRIVACY-POSTURE: an edit overwrites; the words
  as they were when reported are kept with the report, for as long as the report is kept, and
  outlive the message and its author's account.
