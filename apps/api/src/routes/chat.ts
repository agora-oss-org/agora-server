// /v7/:projectId/chat/*  — conversations, members, messages.
// REST writes fan out durable socket.io events (realtime/socket.ts) after the DB commit.
import { Hono } from "hono";
import { and, eq, desc, asc, count, countDistinct, inArray, isNull, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { muteConversationSchema, sendMessageFieldsSchema, safeGif } from "@agora-server/contract";
import type { Variables } from "../http/context.js";
import { Errors } from "../http/errors.js";
import { requireAuth } from "../middleware/auth.js";
import { getDb } from "../db/index.js";
import {
  conversations, conversationMembers, chatMessages, profiles, spaces,
} from "../db/schema/index.js";
import { shapeConversation, shapeConversationMember, shapeUser, loadMessageFiles, shapeConversationPreview, pickOtherMembers } from "../lib/shape.js";
import {
  findMessage, forEveryone, hydrateMessages, isUnread, markRead, messageCursors, softDeleteMessage, toggleMessageReaction,
  type MessageViewer, type ShapedMessage,
} from "../lib/chat-messages.js";
import { relocateHiddenFilesAsync } from "../lib/chat-files.js";
import { storeUpload } from "../lib/images.js";
import { muteDurationToState } from "../lib/mute.js";
import {
  parseBody, createConversationSchema, directConversationSchema, updateConversationSchema,
  sendMessageSchema, editMessageSchema, messageReactionSchema, reportMessageSchema,
  addConversationMemberSchema, convMemberRoleSchema, markConversationReadSchema,
} from "../lib/validation.js";
import { emitToConversation, emitToUser, emitMessageCreated } from "../realtime/socket.js";
import { removedPolicy, excludeRemovedSql, shouldHide, type RemovedPolicy } from "../lib/moderation-visibility.js";
import { logger } from "../lib/logger.js";
import { indexContentAsync } from "../lib/embeddings.js";
import * as webhooks from "../lib/webhooks.js";
import { sanitizeMentions } from "../lib/mentions.js";
import { dispatchChatMessagePush } from "../lib/push/index.js";
import { spaceRepGate } from "../middleware/space-rep.js";
import { enrichSpaceReputation } from "../lib/space-reputation-enrich.js";
import { activeSpaceRole, respondWithSpaceConversation } from "../lib/space-conversation.js";
import {
  conversationRecipientIds, countConversationMembers, effectiveRole, findConversationAccess, hasConversationAccess, inLiveConversation,
  isConversationLive, isLiveConversation, withPostingRule,
  type ConversationRow,
} from "../lib/conversation-access.js";
import { spacePostingRefusal } from "../lib/space-access.js";
import { fileMessageReport } from "../lib/reports.js";
import { announceMemberJoined, deleteConversation, endConversationAccess, lockLiveConversation } from "../lib/conversation-membership.js";

type MemberRow = typeof conversationMembers.$inferSelect;
type MessageRow = typeof chatMessages.$inferSelect;

const conversationNotFound = () => Errors.notFound("chat/conversation-not-found", "Conversation not found");

/** The conversation named in the path. 404 when it does not exist or is deleted, or its space is: they answer alike. */
async function getConversation(c: any): Promise<ConversationRow> {
  const [row] = await getDb().select({ convo: conversations, spaceRule: spaces.postingPermission }).from(conversations)
    .leftJoin(spaces, eq(spaces.id, conversations.spaceId))
    .where(and(eq(conversations.projectId, c.var.projectId), eq(conversations.id, c.req.param("id")), isLiveConversation())).limit(1);
  if (!row) throw conversationNotFound();
  return withPostingRule(row.convo, row.spaceRule);
}

/** Who may post. In a space's chat it is the space's own rule, the one its posts follow and the SDK shows
 *  as `memberPermissions.canPost`, so moderators may post where admins only may. Anywhere else it is
 *  the conversation's. Being in the conversation is checked before this (requireMember). */
async function assertCanPost(c: any, convo: ConversationRow, member: MemberRow): Promise<void> {
  const refused = convo.type === "space"
    ? !convo.spaceId || (await spacePostingRefusal(c, convo.spaceId)) !== null
    : convo.postingPermission === "admins" && member.role !== "admin";
  if (refused) throw Errors.forbidden("chat/posting-restricted", "Only admins can post in this conversation");
}

// The gate on every /conversations/:id route. For a space's conversation it also requires being in the
// space, and the returned `role` is the caller's role there (lib/conversation-access.ts). A conversation
// deleted since getConversation found it lets nobody in, and is a 404 here too: only someone who is really
// no member of a conversation that is still there gets the 403.
async function requireMember(c: any, conversationId: string): Promise<MemberRow> {
  const m = await findConversationAccess(c.var.projectId, conversationId, c.var.auth.userId);
  if (!m) {
    await getConversation(c);
    throw Errors.forbidden("chat/not-a-member", "Not a member of this conversation");
  }
  return m;
}

/** A message that isn't there: the conversation's own 404 when the whole of it was deleted meanwhile. */
async function throwMessageNotFound(c: any): Promise<never> {
  await getConversation(c);
  throw Errors.notFound("chat/message-not-found", "Message not found");
}

const viewerOf = async (c: any): Promise<MessageViewer> => ({ userId: c.var.auth.userId, policy: await removedPolicy(c) });

/** The message named in the path. 404 unless it belongs to the conversation, which the caller is in. */
async function getMessage(c: any, conversationId: string): Promise<MessageRow> {
  const msg = await findMessage(c.var.projectId, conversationId, c.req.param("messageId"));
  return msg ?? throwMessageNotFound(c);
}

/** A parent or quote must be a message of this conversation that the sender can see and its author has not
 *  deleted; links made before a delete stay. A parent must also be top-level: threads are one level deep,
 *  and the SDK would show a reply to a reply nowhere. */
async function assertLinkable(c: any, conversationId: string, messageId: string | null | undefined, policy: RemovedPolicy, kind: "parent" | "quote") {
  if (!messageId) return;
  const msg = await findMessage(c.var.projectId, conversationId, messageId);
  const visible = !!msg && !msg.userDeletedAt && !shouldHide(policy, msg.moderationStatus);
  if (visible && (kind === "quote" || msg.parentMessageId === null)) return;
  await getConversation(c); // a 404 when the whole conversation went meanwhile, taking the message with it
  if (kind === "parent") throw Errors.badRequest("chat/invalid-parent", "Parent message not found in this conversation, deleted, or is itself a reply", "parentMessageId");
  throw Errors.badRequest("chat/invalid-quote", "Quoted message not found in this conversation, or deleted", "quotedMessageId");
}

/** Each conversation's newest top-level message the viewer may see, hydrated in one batch, by conversation
 *  id. One its author deleted keeps its place, blanked by the shaper. */
async function loadLastMessages(projectId: string, conversationIds: string[], viewer: MessageViewer): Promise<Map<string, ShapedMessage>> {
  const rows = (await Promise.all(conversationIds.map((id) => getDb().select().from(chatMessages)
    .where(and(eq(chatMessages.conversationId, id), isNull(chatMessages.parentMessageId), excludeRemovedSql(viewer.policy, chatMessages)))
    .orderBy(desc(chatMessages.createdAt)).limit(1)))).flat();
  return new Map((await hydrateMessages(projectId, rows, viewer)).map((m) => [m.conversationId as string, m]));
}

// Build the inbox ConversationPreview for one (conversation, viewing member): latest message,
// unread count, member count, and ≤5 other active members (empty for space chats).
async function buildConversationPreview(convo: ConversationRow, member: MemberRow, lastMessage: ShapedMessage | null) {
  const [{ u } = { u: 0 }] = await getDb().select({ u: count() }).from(chatMessages)
    .innerJoin(conversationMembers, eq(conversationMembers.conversationId, chatMessages.conversationId))
    .where(and(eq(chatMessages.conversationId, convo.id), eq(conversationMembers.id, member.id), isUnread()));
  const memberCount = await countConversationMembers(convo.id);
  let otherMembers: ReturnType<typeof pickOtherMembers> = [];
  if (convo.type !== "space") {
    const rows = await getDb().select({ p: profiles }).from(conversationMembers)
      .innerJoin(profiles, eq(profiles.id, conversationMembers.userId))
      .where(and(
        eq(conversationMembers.conversationId, convo.id),
        eq(conversationMembers.isActive, true),
        ne(conversationMembers.userId, member.userId),
      ))
      .limit(5);
    otherMembers = pickOtherMembers(rows.map((r) => shapeUser(r.p) as any));
  }
  return shapeConversationPreview(convo, {
    unreadCount: u,
    lastMessage,
    otherMembers,
    memberCount,
    currentMember: shapeConversationMember(member, undefined, member.userId),
  });
}

// Notify each member's inbox of a new conversation. Zero-state preview (unreadCount 0, no lastMessage);
// otherMembers is the rest of the roster (excluding the recipient). Skipped for space chats. The actor
// is included in memberIds but already has the conversation from the REST response — emitting to their
// user room is harmless (their other tabs upsert it) and keeps the helper simple.
async function emitConversationCreated(c: any, convo: ConversationRow, memberIds: string[]) {
  if (convo.type === "space" || memberIds.length === 0) return;
  try {
    const profs = await getDb().select().from(profiles).where(inArray(profiles.id, memberIds));
    const byId = new Map(profs.map((p) => [p.id, p]));
    for (const recipientId of memberIds) {
      const others = memberIds
        .filter((id) => id !== recipientId)
        .map((id) => byId.get(id))
        .filter((p): p is NonNullable<typeof p> => !!p)
        .map((p) => shapeUser(p) as any);
      const preview = shapeConversationPreview(convo, {
        unreadCount: 0,
        lastMessage: null,
        otherMembers: pickOtherMembers(others),
        memberCount: memberIds.length,
      });
      emitToUser(c.var.projectId, recipientId, "conversation:created", preview);
    }
  } catch (err) {
    logger.error("[chat] emitConversationCreated failed");
    logger.debug({ err }, "[chat] emitConversationCreated failed");
  }
}

/** Tell someone added to an existing conversation, in their own room, with the preview THEY would get: their
 *  member row and reactions, and never the removed messages an admin adding them may see. Not for a space's
 *  chat, which people enter by opening it. Never throws: they are added either way. */
async function emitAddedToConversation(projectId: string, convo: ConversationRow, member: MemberRow): Promise<void> {
  if (convo.type === "space") return;
  try {
    const viewer: MessageViewer = { userId: member.userId, policy: { privileged: false } };
    const last = await loadLastMessages(projectId, [convo.id], viewer);
    const preview = await buildConversationPreview(convo, member, last.get(convo.id) ?? null);
    if (!(await findConversationAccess(projectId, convo.id, member.userId))) return; // removed again meanwhile
    emitToUser(projectId, member.userId, "conversation:created", preview);
  } catch (err) {
    logger.error("chat: telling an added member failed");
    logger.debug({ err, conversationId: convo.id }, "chat: telling an added member failed");
  }
}

/** A conversation for one member. The SDK replaces its stored copy with a response, so any route that answers
 *  one must carry the count and the caller's own row. */
async function shapeConversationFor(convo: ConversationRow, member: MemberRow) {
  return shapeConversation(convo, {
    memberCount: await countConversationMembers(convo.id), currentMember: shapeConversationMember(member, undefined, member.userId),
  });
}

export const chatRoutes = new Hono<{ Variables: Variables }>()
  .use("*", spaceRepGate("context"))
  // ── conversations ─────────────────────────────────────────────────────────
  .get("/conversations", requireAuth, async (c) => {
    // SDK contract (useConversations): cursor pagination, response `{ conversations, hasMore }`.
    // It sends `limit`, optional `types` (csv), and a cursor as `cursor` (last item's lastMessageAt,
    // omitted when null) + `cursorCreatedAt` (last item's createdAt). We order by recent activity
    // — COALESCE(lastMessageAt, createdAt) DESC — and keyset on that same boundary.
    const uid = c.var.auth!.userId;
    const limit = Math.min(Number(c.req.query("limit")) || 20, 100);
    const typesParam = c.req.query("types");
    const types = typesParam ? typesParam.split(",").map((s) => s.trim()).filter(Boolean) : null;
    const boundary = c.req.query("cursor") || c.req.query("cursorCreatedAt"); // ISO timestamp

    const conds = [
      eq(conversationMembers.projectId, c.var.projectId),
      eq(conversationMembers.userId, uid),
      hasConversationAccess(),
    ];
    if (types && types.length) conds.push(inArray(conversations.type, types as any));
    if (boundary) conds.push(sql`COALESCE(${conversations.lastMessageAt}, ${conversations.createdAt}) < ${boundary}::timestamptz`);

    const rows = await getDb().select({ convo: conversations, member: conversationMembers, role: effectiveRole(), spaceRule: spaces.postingPermission })
      .from(conversationMembers)
      .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
      .leftJoin(spaces, eq(spaces.id, conversations.spaceId))
      .where(and(...conds))
      .orderBy(sql`COALESCE(${conversations.lastMessageAt}, ${conversations.createdAt}) DESC`)
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = await loadLastMessages(c.var.projectId, page.map((r) => r.convo.id), await viewerOf(c));
    const data = await Promise.all(page.map(({ convo, member, role, spaceRule }) => buildConversationPreview(withPostingRule(convo, spaceRule), { ...member, role }, last.get(convo.id) ?? null)));
    return c.json(await enrichSpaceReputation(c, { conversations: data, hasMore }));
  })
  .post("/conversations", requireAuth, async (c) => {
    const projectId = c.var.projectId;
    const uid = c.var.auth!.userId;
    const body = parseBody(createConversationSchema, await c.req.json().catch(() => ({})), "chat");
    const [convo] = await getDb().insert(conversations).values({
      projectId, type: body.type ?? "group", name: body.name, description: body.description,
      spaceId: body.spaceId, createdById: uid, postingPermission: body.postingPermission,
    }).returning();
    // Creator is admin; supplied members join as members.
    const memberIds = [...new Set([uid, ...(body.memberIds ?? [])])];
    const members = await getDb().insert(conversationMembers).values(memberIds.map((userId) => ({
      projectId, conversationId: convo!.id, userId, role: userId === uid ? "admin" as const : "member" as const,
    }))).onConflictDoNothing().returning();
    logger.info({ projectId, conversationId: convo!.id, userId: uid, type: convo!.type, spaceId: convo!.spaceId ?? null, members: memberIds.length }, "chat: conversation created");
    await emitConversationCreated(c, convo!, memberIds);
    // The SDK's createGroup puts this reply straight into its inbox list, so it is an inbox row.
    return c.json(await enrichSpaceReputation(c, await buildConversationPreview(convo!, members.find((m) => m.userId === uid)!, null)), 201);
  })
  .post("/conversations/direct", requireAuth, async (c) => {
    const projectId = c.var.projectId;
    const uid = c.var.auth!.userId;
    const other = parseBody(directConversationSchema, await c.req.json().catch(() => ({})), "chat").userId.toLowerCase(); // both name the same lock below
    if (other === uid) throw Errors.badRequest("chat/self-direct", "Cannot start a direct chat with yourself");
    // Get-or-create the 1:1 direct conversation between the two users. A deleted one stays deleted. The lock is
    // on the pair: when both open it at once (a delete leaves both without one), the second finds the first's.
    const opened = await getDb().transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${["direct-chat", projectId, ...[uid, other].sort()].join(":")}, 0))`);
      // Their row as it is, even inactive: a direct chat they left is still found here. One statement, so the
      // chat answered was not deleted when it was found. The oldest, if a pair has two from before the lock.
      const [found] = await tx.select({ convo: conversations, member: conversationMembers }).from(conversations)
        .innerJoin(conversationMembers, and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.userId, uid)))
        .where(and(
          eq(conversations.projectId, projectId), eq(conversations.type, "direct"), isNull(conversations.deletedAt),
          sql`exists (select 1 from conversation_members o where o.conversation_id = ${conversations.id} and o.user_id = ${other}::uuid)`,
        )).orderBy(asc(conversations.createdAt), asc(conversations.id)).limit(1);
      if (found) return { ...found, created: false };
      const [convo] = await tx.insert(conversations).values({ projectId, type: "direct", createdById: uid }).returning();
      const members = await tx.insert(conversationMembers).values([
        { projectId, conversationId: convo!.id, userId: uid, role: "member" as const },
        { projectId, conversationId: convo!.id, userId: other, role: "member" as const },
      ]).returning();
      return { convo: convo!, member: members.find((m) => m.userId === uid)!, created: true };
    });
    if (opened.created) await emitConversationCreated(c, opened.convo, [uid, other]);
    return c.json(await shapeConversationFor(opened.convo, opened.member), opened.created ? 201 : 200);
  })
  // Total unread across the user's active conversations. MUST stay above /conversations/:id
  // (the SDK's chat-context fetches this on load; otherwise "unread-count" is captured as an :id → 500).
  .get("/conversations/unread-count", requireAuth, async (c) => {
    const me = c.var.auth!.userId;
    const [r] = await getDb().select({ totalUnread: count(), unreadConversationCount: countDistinct(chatMessages.conversationId) })
      .from(conversationMembers)
      .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
      .innerJoin(chatMessages, eq(chatMessages.conversationId, conversationMembers.conversationId))
      .where(and(eq(conversationMembers.projectId, c.var.projectId), eq(conversationMembers.userId, me), hasConversationAccess(), isUnread()));
    return c.json(r ?? { totalUnread: 0, unreadConversationCount: 0 });
  })
  .get("/conversations/:id/preview", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    const last = await loadLastMessages(c.var.projectId, [convo.id], await viewerOf(c));
    return c.json(await enrichSpaceReputation(c, await buildConversationPreview(convo, member, last.get(convo.id) ?? null)));
  })
  .get("/conversations/:id", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    return c.json(await enrichSpaceReputation(c, await shapeConversationFor(convo, member)));
  })
  .patch("/conversations/:id", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    if (member.role !== "admin") throw Errors.forbidden("chat/not-admin", "Admin only");
    const body = parseBody(updateConversationSchema, await c.req.json().catch(() => ({})), "chat");
    const [row] = await getDb().update(conversations).set({
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
    }).where(and(eq(conversations.id, convo.id), isNull(conversations.deletedAt))).returning();
    if (!row) throw conversationNotFound(); // deleted meanwhile
    emitToConversation(convo.id, "conversation:updated", { id: convo.id, name: row!.name, description: row!.description } as any);
    return c.json(await shapeConversationFor({ ...row!, postingPermission: convo.postingPermission }, member));
  })
  .delete("/conversations/:id", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    // Having opened a space's chat first is not ownership of it: there, only the space's admins delete.
    const isCreator = convo.type !== "space" && convo.createdById === c.var.auth!.userId;
    if (member.role !== "admin" && !isCreator) throw Errors.forbidden("chat/not-admin", "Admin only");
    await deleteConversation(c.var.projectId, convo.id);
    return c.json({ success: true });
  })
  .delete("/conversations/:id/leave", requireAuth, async (c) => {
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    await endConversationAccess(c.var.projectId, convo.id, c.var.auth!.userId);
    return c.json({ success: true });
  })
  .post("/conversations/:id/read", requireAuth, async (c) => {
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    // Only an empty body means "everything": a broken one must not mark unseen messages read.
    const raw = await c.req.text();
    let json: unknown = {};
    if (raw.trim()) try { json = JSON.parse(raw); } catch { throw Errors.badRequest("chat/invalid-body", "Body is not valid JSON"); }
    const { messageId } = parseBody(markConversationReadSchema, json, "chat");
    if (!(await markRead(c.var.projectId, convo.id, c.var.auth!.userId, messageId))) await throwMessageNotFound(c);
    return c.json({ success: true });
  })
  .post("/conversations/:id/mute", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id); // acting user must be a member
    const body = parseBody(muteConversationSchema, await c.req.json().catch(() => ({})), "chat");
    const { mutedUntil, mutedForever } = muteDurationToState(body.duration, new Date());
    const [row] = await getDb().update(conversationMembers)
      .set({ mutedUntil, mutedForever, updatedAt: new Date() })
      .where(and(
        eq(conversationMembers.projectId, c.var.projectId),
        eq(conversationMembers.conversationId, convo.id),
        eq(conversationMembers.userId, c.var.auth!.userId),
      ))
      .returning();
    return c.json(await enrichSpaceReputation(c, { currentMember: shapeConversationMember({ ...row!, role: member.role }, undefined, member.userId) }));
  })
  // ── members ────────────────────────────────────────────────────────────────
  .get("/conversations/:id/members", requireAuth, async (c) => {
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    const rows = await getDb().select({ m: conversationMembers, p: profiles, role: effectiveRole() })
      .from(conversationMembers).innerJoin(profiles, eq(profiles.id, conversationMembers.userId))
      .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
      .where(and(eq(conversationMembers.conversationId, convo.id), hasConversationAccess()))
      .orderBy(asc(conversationMembers.createdAt));
    return c.json(await enrichSpaceReputation(c, { data: rows.map((r) => shapeConversationMember({ ...r.m, role: r.role }, shapeUser(r.p), c.var.auth!.userId)) }));
  })
  .post("/conversations/:id/members", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    if (member.role !== "admin") throw Errors.forbidden("chat/not-admin", "Admin only");
    const body = parseBody(addConversationMemberSchema, await c.req.json().catch(() => ({})), "chat");
    // A space's chat holds only people in the space, and their role there decides their role here.
    let role = body.role ?? "member";
    if (convo.type === "space") {
      const spaceRole = await activeSpaceRole(c.var.projectId, convo.spaceId, body.userId);
      if (!spaceRole) throw Errors.forbidden("chat/space-not-member", "They must join the space first");
      role = spaceRole === "admin" ? "admin" : "member";
    }
    const alreadyIn = await findConversationAccess(c.var.projectId, convo.id, body.userId);
    const row = await getDb().transaction(async (tx) => {
      if (!(await lockLiveConversation(tx, c.var.projectId, convo.id))) throw conversationNotFound(); // deleted meanwhile
      const [added] = await tx.insert(conversationMembers)
        .values({ projectId: c.var.projectId, conversationId: convo.id, userId: body.userId, role })
        .onConflictDoUpdate({ target: [conversationMembers.conversationId, conversationMembers.userId], set: { isActive: true, leftAt: null } })
        .returning();
      return added!;
    });
    // On a conflict the stored role stays, which means nothing in a space's chat: answer the real one.
    const shaped = await announceMemberJoined(convo.type === "space" ? { ...row, role } : row);
    if (!alreadyIn) await emitAddedToConversation(c.var.projectId, convo, row);
    return c.json(await enrichSpaceReputation(c, shaped), 201);
  })
  .delete("/conversations/:id/members/:memberId", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    if (member.role !== "admin") throw Errors.forbidden("chat/not-admin", "Admin only");
    await endConversationAccess(c.var.projectId, convo.id, c.req.param("memberId"));
    return c.json({ success: true });
  })
  .patch("/conversations/:id/members/:memberId/role", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    if (member.role !== "admin") throw Errors.forbidden("chat/not-admin", "Admin only");
    // Roles in a space's chat are the space's. Storing one here would answer success and change nothing.
    if (convo.type === "space") throw Errors.badRequest("chat/space-role", "Change this member's role in the space");
    const { role } = parseBody(convMemberRoleSchema, await c.req.json().catch(() => ({})), "chat");
    const [row] = await getDb().update(conversationMembers).set({ role })
      .where(and(eq(conversationMembers.conversationId, convo.id), eq(conversationMembers.userId, c.req.param("memberId")))).returning();
    if (!row) throw Errors.notFound("chat/member-not-found", "Member not found");
    return c.json(await enrichSpaceReputation(c, shapeConversationMember(row, undefined, c.var.auth!.userId)));
  })
  // ── messages ───────────────────────────────────────────────────────────────
  .get("/conversations/:id/messages", requireAuth, async (c) => {
    // SDK contract (useFetchManyChatMessages): cursor pagination, response
    // `{ messages, hasMore, oldestCreatedAt, newestCreatedAt }`.
    // Params: `limit`, `sort` (desc main stream / asc thread), `before` (ISO timestamp — fetch
    // messages created strictly before it), `parentId` (thread replies; absent ⇒ top-level stream).
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    const limit = Math.min(Number(c.req.query("limit")) || 20, 100);
    const parentId = c.req.query("parentId");
    const before = c.req.query("before"); // ISO timestamp cursor (back-pagination)
    const after = c.req.query("after");   // ISO timestamp cursor (reconnect catch-up — forward)
    if (after !== undefined && Number.isNaN(new Date(after).getTime())) {
      throw Errors.badRequest("chat/invalid-after", "after must be an ISO timestamp", "after");
    }
    // Reconnect catch-up reads forward (ascending) regardless of sort; back-pagination respects sort.
    const order = (after !== undefined || c.req.query("sort") === "asc") ? asc(chatMessages.createdAt) : desc(chatMessages.createdAt);

    const conds = [eq(chatMessages.conversationId, convo.id)];
    // Main stream = top-level messages; thread view = replies to a specific parent.
    conds.push(parentId ? eq(chatMessages.parentMessageId, parentId) : sql`${chatMessages.parentMessageId} is null`);
    if (before) conds.push(sql`${chatMessages.createdAt} < ${before}::timestamptz`);
    // date_trunc: the API returns ms-precision timestamps; DB stores µs. Without truncation,
    // a cursor of '...123Z' (ms) would include the cursor message (db: ...123456µs > ...123000µs).
    if (after !== undefined) conds.push(sql`date_trunc('milliseconds', ${chatMessages.createdAt}) > ${after}::timestamptz`);
    // Hide moderation-removed messages from members (operators bypass for review) — mirrors entities/comments.
    const viewer = await viewerOf(c);
    const removedFilter = excludeRemovedSql(viewer.policy, chatMessages);
    if (removedFilter) conds.push(removedFilter);

    const rows = await getDb().select().from(chatMessages)
      .where(and(...conds))
      .orderBy(order)
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const messages = await hydrateMessages(c.var.projectId, rows.slice(0, limit), viewer);
    return c.json(await enrichSpaceReputation(c, { messages, hasMore, ...messageCursors(messages) }));
  })
  .post("/conversations/:id/messages", requireAuth, async (c) => {
    const convo = await getConversation(c);
    const member = await requireMember(c, convo.id);
    await assertCanPost(c, convo, member);
    // The SDK's useSendMessage sends multipart/form-data when files are attached, JSON otherwise.
    let body: z.infer<typeof sendMessageFieldsSchema>;
    let attachedFiles: File[] = [];
    if ((c.req.header("content-type") ?? "").includes("multipart/form-data")) {
      const form = await c.req.parseBody({ all: true });
      const str = (k: string): string | undefined => {
        const v = form[k]; return typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : undefined;
      };
      const json = (k: string): unknown => { const s = str(k); if (!s) return undefined; try { return JSON.parse(s); } catch { throw Errors.badRequest("chat/invalid-body", `Invalid JSON in '${k}'`, k); } };
      // Same fields and limits as a JSON send; only the "content or gif" rule differs (files count too).
      body = parseBody(sendMessageFieldsSchema, {
        content: str("content"), gif: json("gif"), mentions: json("mentions"), metadata: json("metadata"),
        parentMessageId: str("parentMessageId"), quotedMessageId: str("quotedMessageId"), localId: str("localId"),
      }, "chat");
      const f = form["files"];
      attachedFiles = (Array.isArray(f) ? f : f ? [f] : []).filter((x): x is File => typeof x !== "string");
      if (!body.content && !body.gif && attachedFiles.length === 0) {
        throw Errors.badRequest("chat/empty-message", "Message needs content, a gif, or a file");
      }
    } else {
      body = parseBody(sendMessageSchema, await c.req.json().catch(() => ({})), "chat");
    }
    const viewer = await viewerOf(c);
    await assertLinkable(c, convo.id, body.parentMessageId, viewer.policy, "parent");
    await assertLinkable(c, convo.id, body.quotedMessageId, viewer.policy, "quote");
    const check = await webhooks.validate(c.var.projectId, "message.created", { ...body, conversationId: convo.id, userId: c.var.auth!.userId });
    if (!check.valid) throw Errors.forbidden("chat/rejected", check.message ?? "Message rejected by validation webhook");
    const mentions = await sanitizeMentions(c.var.projectId, body.mentions); // not in the transaction: it takes a connection of its own
    // Trigger (0002) bumps conversation.last_message_at + parent thread_reply_count.
    const stored = await getDb().transaction(async (tx) => {
      if (!(await lockLiveConversation(tx, c.var.projectId, convo.id))) throw conversationNotFound(); // deleted meanwhile
      const [inserted] = await tx.insert(chatMessages).values({
        projectId: c.var.projectId, conversationId: convo.id, userId: c.var.auth!.userId,
        content: body.content, gif: body.gif, mentions, metadata: body.metadata ?? undefined,
        parentMessageId: body.parentMessageId, quotedMessageId: body.quotedMessageId,
      }).returning();
      return inserted!;
    });
    // Upload any attached files (images → variants, others as-is), linked to this message.
    for (const file of attachedFiles) {
      await storeUpload({ projectId: c.var.projectId, userId: c.var.auth!.userId, file, assoc: { chatMessageId: stored.id } });
    }
    // Hidden while they were uploading: the move that followed did not see these files. Does nothing otherwise.
    if (attachedFiles.length > 0) relocateHiddenFilesAsync({ projectId: c.var.projectId, messageId: stored.id });
    const recipients = await conversationRecipientIds(convo.id);
    // The message is in the list since the insert, and uploads take a while: if its author has deleted it
    // meanwhile (from another device), the broadcast below must not carry its words. Read as late as possible.
    const row = await findMessage(c.var.projectId, convo.id, stored.id);
    const [hydrated] = row ? await hydrateMessages(c.var.projectId, [row], viewer) : [];
    // The whole conversation can go meanwhile too, and then nothing goes out: no event, push, webhook or
    // embedding, and the sender gets what a missing conversation answers. The message stays stored with the rest.
    if (!row || !(await isConversationLive(c.var.projectId, convo.id))) throw conversationNotFound();
    // localId lets the SDK replace its optimistic message; echoed, never stored.
    const shaped: ShapedMessage = { ...hydrated!, ...(body.localId !== undefined ? { localId: body.localId } : {}) };
    const broadcast = forEveryone(shaped);
    if (!row.userDeletedAt) indexContentAsync(c.var.projectId, "message", row.id, row.content);
    logger.debug({ projectId: c.var.projectId, conversationId: convo.id, messageId: row.id, userId: c.var.auth!.userId, parentMessageId: row.parentMessageId ?? null, files: attachedFiles.length }, "chat: message created");
    emitMessageCreated(convo.id, c.var.projectId, recipients, broadcast);
    // Fan out background push to every OTHER member with access (fire-and-forget; honors mute + opt-out).
    for (const userId of recipients) {
      if (userId !== c.var.auth!.userId) dispatchChatMessagePush(c.var.projectId, userId, convo.id);
    }
    webhooks.broadcast(c.var.projectId, "message.created.complete", broadcast);
    if (row.parentMessageId) {
      const [parent] = await getDb().select({ n: chatMessages.threadReplyCount }).from(chatMessages).where(eq(chatMessages.id, row.parentMessageId)).limit(1);
      emitToConversation(convo.id, "thread:reply_count", { messageId: row.parentMessageId, conversationId: convo.id, threadReplyCount: parent?.n ?? 0 });
    }
    return c.json(await enrichSpaceReputation(c, shaped), 201);
  })
  .patch("/conversations/:id/messages/:messageId", requireAuth, async (c) => {
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    const msg = await getMessage(c, convo.id);
    if (msg.userId !== c.var.auth!.userId) throw Errors.forbidden("chat/not-author", "Not the message author");
    // The edit would be broadcast, so it would put words back on a message nobody is shown any more.
    if (msg.userDeletedAt) throw Errors.badRequest("chat/message-deleted", "Deleted messages cannot be edited");
    if (msg.moderationStatus === "removed") throw Errors.badRequest("chat/message-removed", "Removed messages cannot be edited");
    const body = parseBody(editMessageSchema, await c.req.json().catch(() => ({})), "chat");
    // Same rule as a send: something must be left. Only an edit of the content or gif can break it.
    if (body.content !== undefined || body.gif !== undefined) {
      const content = body.content !== undefined ? body.content : msg.content;
      const gif = body.gif !== undefined ? body.gif : msg.gif;
      if (!content && !gif && (await loadMessageFiles(c.var.projectId, [msg.id])).size === 0) {
        throw Errors.badRequest("chat/empty-message", "Message needs content, a gif, or a file");
      }
    }
    const [row] = await getDb().update(chatMessages).set({
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.gif !== undefined ? { gif: body.gif } : {}),
      ...(body.mentions !== undefined ? { mentions: await sanitizeMentions(c.var.projectId, body.mentions) } : {}),
      ...(body.metadata !== undefined ? { metadata: body.metadata ?? {} } : {}),
      editedAt: new Date(),
    }).where(and(eq(chatMessages.id, msg.id), isNull(chatMessages.userDeletedAt), excludeRemovedSql({ privileged: false }, chatMessages), inLiveConversation())).returning();
    if (!row) await getConversation(c); // a 404 when the whole conversation went meanwhile
    if (!row) throw Errors.badRequest("chat/message-deleted", "Deleted messages cannot be edited"); // deleted or removed meanwhile
    emitToConversation(convo.id, "message:updated", {
      messageId: row!.id, conversationId: convo.id, content: row!.content, gif: safeGif(row!.gif),
      mentions: row!.mentions as any, metadata: row!.metadata as any, editedAt: row!.editedAt,
    });
    const [shaped] = await hydrateMessages(c.var.projectId, [row], await viewerOf(c));
    return c.json(await enrichSpaceReputation(c, shaped));
  })
  .delete("/conversations/:id/messages/:messageId", requireAuth, async (c) => {
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    const msg = await getMessage(c, convo.id);
    if (msg.userId !== c.var.auth!.userId) throw Errors.forbidden("chat/not-author", "Not the message author");
    // Always soft: the words are kept for moderation review and served to nobody here (lib/chat-messages.ts).
    // A repeat is a success that announces nothing.
    const userDeletedAt = await softDeleteMessage(c.var.projectId, msg.id);
    if (userDeletedAt) emitToConversation(convo.id, "message:deleted", { messageId: msg.id, conversationId: convo.id, userDeletedAt });
    return c.json({ success: true });
  })
  .post("/conversations/:id/messages/:messageId/reactions", requireAuth, async (c) => {
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    const { emoji } = parseBody(messageReactionSchema, await c.req.json().catch(() => ({})), "chat");
    const viewer = await viewerOf(c);
    const messageId = c.req.param("messageId").toLowerCase(); // as every client has it: the event is matched on it
    const toggled = await toggleMessageReaction(c.var.projectId, convo.id, messageId, emoji, viewer);
    if (!toggled) return throwMessageNotFound(c);
    const { delta, reactionCounts } = toggled;
    emitToConversation(convo.id, "message:reaction", { messageId, conversationId: convo.id, emoji, userId: viewer.userId, delta, reactionCounts });
    return c.json(toggled);
  })
  // The SDK reports through POST /reports with targetType "message"; this path stays for older clients.
  .post("/conversations/:id/messages/:messageId/report", requireAuth, async (c) => {
    const convo = await getConversation(c);
    await requireMember(c, convo.id);
    const body = parseBody(reportMessageSchema, await c.req.json().catch(() => ({})), "chat");
    await fileMessageReport({
      projectId: c.var.projectId, reporter: await viewerOf(c), conversationId: convo.id,
      messageId: c.req.param("messageId"), reason: body.reason, details: body.details,
    });
    return c.json({ success: true }, 201);
  })
  // ── space conversation (get-or-create, space-member gated) ──────────────────
  // The SDK calls GET /spaces/:id/conversation (routes/spaces.ts); this path stays for older clients.
  .get("/spaces/:spaceId/conversation", requireAuth, (c) => respondWithSpaceConversation(c, c.req.param("spaceId")));
