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

## Task 6: deleting a message (audit 5) — WAITS for Jenova's decision

- A chat message's delete keeps a scrubbed row (content, gif, mentions, metadata cleared, files
  deleted, `user_deleted_at` set) so replies and quotes keep their place; the shaper blanks the
  same fields. This changes `docs/PRIVACY-POSTURE.md`; do not start until the ledger records the
  decision.

## Task 7: record and check

- `docs/MANIFEST.md` and `docs/MODELS.md` corrected where the audit's section 7 says they disagree
  with the SDK; `CHANGELOG.md` complete; the audit's unfixed items (16, 17, 19, 22, 23, 25, 26, and
  the two the server cannot resolve) listed in a "Not fixed here" section of the audit file.
- `pnpm -r typecheck`, `pnpm test`, the full chat, spaces and reports integration files.
