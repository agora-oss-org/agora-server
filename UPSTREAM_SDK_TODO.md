# Upstream SDK TODO — what the v7.13.5 sync asks of the server

The SDK ([agora-sdk](https://github.com/jenova-marie/agora-sdk)) merged upstream Sublay
**v7.13.5** on 2026-12-29 (was v7.8.2; SDK commit `01dbb13f` on `agora`). That brought in hooks
that call routes this server does not have, and changed what a few existing routes are sent or
expected to return.

This file lists every one. It was produced by comparing the routes the SDK newly calls against
`apps/api/src/routes/` and `packages/contract/src/schemas.ts` on branch `root`.

**How far the check went:** paths and methods were matched for every item. Request and response
bodies were read only where a section says so. Nothing here was exercised against a running
server. All paths are relative to `/v7/:projectId`.

Earlier syncs: [docs/SDK-V7.6.2-SERVER-SPEC.md](docs/SDK-V7.6.2-SERVER-SPEC.md),
[docs/SDK-V7.8.2-SERVER-SPEC.md](docs/SDK-V7.8.2-SERVER-SPEC.md).

Standard chat was then checked field by field, beyond this list. What is still open there is in "Not fixed here" of
[the chat contract audit](docs/superpowers/specs/2026-12-29-chat-sdk-contract-audit.md).

## Do first

- [x] **`PATCH /spaces/:spaceId/members/:memberId/ban`** (built 2026-12-29) — upstream renamed `useRemoveMember` to
      `useBanMember` and pointed it here. The server has `PATCH …/unban` and
      `DELETE /spaces/:id/members/:memberId`, but no `ban`. This is the only item that breaks
      something apps already use by changing its name: an app that follows the rename gets a 404. The hook sends no
      body.
- [x] **`GET /spaces/:spaceId/conversation`** (built 2026-12-29, both paths served) — upstream moved the space-chat lookup
      (`useFetchSpaceConversation`) here from `/chat/spaces/:spaceId/conversation`. The server
      only had the old path (`routes/chat.ts`), so opening a space's chat was a 404. The old path
      stays for apps on an older SDK.
- [ ] **Suspension error code** — the SDK turns a **403 with `code: "user/suspended"`** into a
      typed `SuspendedError` carrying `reason` and `endDate` from the body. The server answers a
      suspended account with `auth/suspended` and no `reason` / `endDate`
      (`packages/core/src/middleware/auth.ts`). As it stands the SDK never raises
      `SuspendedError`; apps see a plain 403. Either emit `user/suspended` with those two fields,
      or tell the SDK side to map `auth/suspended`.

## New features with no routes

### Workspaces — 20 routes, nothing exists

No `workspace` route, schema or table exists on the server.

- [ ] `GET /workspaces` — `useFetchManyWorkspaces`
- [ ] `POST /workspaces` — `useCreateWorkspace`
- [ ] `GET /workspaces/:id` — `useFetchWorkspace`
- [ ] `PATCH /workspaces/:id` — `useUpdateWorkspace`
- [ ] `DELETE /workspaces/:id` — `useDeleteWorkspace`
- [ ] `PATCH /workspaces/:id/inherit-flag` — `useUpdateWorkspaceInheritFlag`
- [ ] `POST /workspaces/:id/transfer-ownership` — `useTransferWorkspaceOwnership`
- [ ] `GET /workspaces/:id/authority/me` — `useFetchWorkspaceAuthority`
- [ ] `GET /workspaces/:id/members` — `useFetchWorkspaceMembers`
- [ ] `GET /workspaces/:id/members/:userId` — `useFetchWorkspaceMemberStanding`
- [ ] `PATCH /workspaces/:id/members/:userId` — `useUpdateWorkspaceMember`
- [ ] `DELETE /workspaces/:id/members/:userId` — `useRemoveWorkspaceMember`
- [ ] `DELETE /workspaces/:id/members/me` — `useLeaveWorkspace`
- [ ] `POST /workspaces/:id/members/:userId/remove-from-subtree` —
      `useRemoveWorkspaceMemberFromSubtree`
- [ ] `GET /workspaces/:id/invites` — `useFetchWorkspaceInvites`
- [ ] `POST /workspaces/:id/invites` — `useCreateWorkspaceInvite`
- [ ] `POST /workspaces/:id/invites/:inviteId/resend` — `useResendWorkspaceInvite`
- [ ] `POST /workspaces/:id/invites/:inviteId/revoke` — `useRevokeWorkspaceInvite`
- [ ] `GET /me/workspace-invites` — `useFetchMyWorkspaceInvites`
- [ ] `POST /workspace-invites/:inviteId/accept` — `useAcceptWorkspaceInvite`
- [ ] `POST /workspace-invites/:inviteId/decline` — `useDeclineWorkspaceInvite`

Bodies not read. Source: `packages/core/src/hooks/workspaces/` in the SDK.

### User blocking — 4 routes, nothing exists

- [ ] `POST /users/:userId/block` — `useBlockUser`
- [ ] `DELETE /users/:userId/block` — `useUnblockUser`
- [ ] `GET /users/:userId/block` — `useFetchBlockStatus`
- [ ] `GET /blocks` — `useFetchBlockedUsers` (the caller's own block list)

`useBlockManager` wraps these four. Upstream also applies block exclusions to feeds and comments
server-side; whether Agora wants that is a design decision, not something the SDK sends.
Source: `packages/core/src/hooks/relationships/blocks/`.

### Reputation grants — 2 routes, nothing exists

- [ ] `POST /reputation-grants` — `useCreateReputationGrant`. Body read: `recipientId`,
      `amount`, optional `spaceId`, `note`, `metadata`. Upstream documents it as a **debited
      transfer** — the amount leaves the sender's balance.
- [ ] `GET /reputation-grants` — `useFetchManyReputationGrants`

### Space moderation — 2 routes

- [ ] `PATCH /spaces/:spaceId/entities/:entityId/nsfw` — `useSetSpaceEntityNsfw`. Body read:
      `{ nsfw: boolean }`. No `nsfw` field exists anywhere in the server today.
- [x] `PATCH /spaces/:spaceId/chat/reports/:reportId` — `useHandleSpaceChatReport`. Body read:
      `{ messageId, actions, summary, userId, reason, actingUserId }`. The server has the
      matching routes for entity and comment reports (`/spaces/:id/reports/entity/:entityId`,
      `…/comment/:commentId`) and, since migration `0070`, this one.

### Auth

- [ ] `POST /auth/set-password` — `useAuth().setPassword`. Body read: `{ newPassword }`, sent
      with the bearer token and **no current password** — it is for an account that has none
      (signed up through OAuth or an external token). Must refuse an account that already has
      one, or it becomes a password change with no check.

### Tables

- [ ] `GET /db/:tableName/:rowId` — `useTableRow`. The server has list, create, patch, delete and
      restore on `/db`, but no single-row read.

## Existing routes whose contract moved

- [ ] **`POST /auth/sign-out` — push unbind.** The SDK now adds `pushDevice` (the device
      identifier) to the body and expects the server to unbind that device from the account in
      the same call. `signOutSchema` accepts only `refreshToken`, so `pushDevice` is dropped and
      nothing is unbound: a signed-out user keeps receiving that account's notifications until
      the device is deregistered some other way. What the SDK understands in reply:
  - an error with `code` `auth/device-deregistration-failed` or `auth/sign-out-failed` means
    "unbind attempted, nothing committed" — the SDK then **keeps the user signed in** so they
    can retry;
  - a `200` whose body has `code: "auth/push-unbind-status-unknown"` means "signed out, unbind
    skipped" — the SDK signs out and logs a warning;
  - any other failure: the SDK signs out locally anyway.
- [ ] **`POST /auth/change-password` — `pushDevice`.** The SDK may send `pushDevice` here too.
      `changePasswordSchema` drops it. What upstream does with it was not read.
- [ ] **`POST /auth/send-verification-email` — `mode`.** The SDK now always sends `mode`
      (`"link"` or `"code"`), optionally `tokenFormat` (`hex` / `numeric` / `alpha` /
      `alphanumeric`), `tokenLength` and `redirectUrl`, plus Agora's own `emailRedirectTo`. It
      sends **no `email`** and now goes out with the bearer token. `emailSchema` requires
      `email` and knows none of the new fields, so on paper this call is rejected. Not run —
      confirm, then decide whether the server reads the user from the token.
- [ ] **`POST /auth/verify-email`.** The SDK sends `{ token }`; the route reads `tokenHash` and
      `type` from `verifyEmailSchema`. Not checked whether the schema maps one to the other, and
      there is no handling for the new short `code` mode.

## Already covered

- **Connections** — all twelve routes the SDK calls exist in `routes/connections.ts`.
- **Push devices** — `POST` and `DELETE /push-notifications/devices` exist. The SDK now also
  calls them for a *non-active* stored account with that account's own token, to keep per-account
  push toggles (`useAccountPushToggle`) in step; the routes need nothing new for that.

## Server routes the SDK no longer calls

Upstream removed the hooks; the routes are harmless and can stay or go.

- `GET` / `PATCH /spaces/:id/digest-config` — `useFetchDigestConfig`, `useUpdateDigestConfig`
  removed.
- `POST /chat/conversations/:id/messages/:messageId/report` — `useReportMessage` removed.

## Client-only changes, for context

Nothing to build, but they change what the server sees.

- **Requests wait for sign-in to settle.** Upstream's new auth gate holds every request until the
  boot-time token refresh finishes (5-second ceiling), and refreshes a token that is within 60
  seconds of expiry *before* sending. Expect fewer 401s and slightly more
  `/auth/request-new-access-token` calls.
- **Refresh on 401 only.** The SDK refreshes and retries on any 401 and never on a 403. That
  depends on this server keeping 401 for "token missing or expired" and 403 for "not allowed".
- **Five-account cap.** The SDK stores at most five signed-in accounts per device and refuses a
  sixth sign-in on the client. When it refuses, it signs the just-issued session out again.
- **`Bearer null` is gone.** A signed-out client now sends no `Authorization` header at all.
