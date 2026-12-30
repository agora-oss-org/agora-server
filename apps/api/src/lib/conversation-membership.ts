// Starting and ending a person's place in a conversation: the row, the live event, and the rooms.
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { conversations, conversationMembers, profiles, spaces, spaceMembers } from "../db/schema/index.js";
import { closeConversationRoom, emitMemberLeft, emitToConversation, evictFromConversation } from "../realtime/socket.js";
import type { ConversationMemberRow } from "./conversation-access.js";
import { shapeConversationMember, shapeUser } from "./shape.js";

/** Tell the room someone joined; returns the shaped member (with `user`) for the caller's own reply.
 *  Mute state is private to its owner, so the broadcast leaves it out. */
export async function announceMemberJoined(row: ConversationMemberRow) {
  const [p] = await getDb().select().from(profiles).where(eq(profiles.id, row.userId)).limit(1);
  const shaped = shapeConversationMember(row, p ? shapeUser(p) : null);
  const { mutedUntil: _until, mutedForever: _forever, ...member } = shaped;
  emitToConversation(row.conversationId, "member:joined", { conversationId: row.conversationId, member });
  return shaped;
}

/** End someone's access: row inactive, `member:left` to the room and to them, their sockets out of the
 *  room. Safe to repeat: the event goes out only when the row was active, the sockets are always
 *  removed (a row can be inactive while a socket is still in the room). */
export async function endConversationAccess(projectId: string, conversationId: string, userId: string): Promise<void> {
  const left = await getDb().update(conversationMembers).set({ isActive: false, leftAt: new Date() })
    .where(and(
      eq(conversationMembers.projectId, projectId),
      eq(conversationMembers.conversationId, conversationId),
      eq(conversationMembers.userId, userId),
      eq(conversationMembers.isActive, true),
    )).returning({ userId: conversationMembers.userId });
  // The id as stored, not as it arrived in a URL: rooms are matched by text.
  const who = left[0]?.userId ?? userId;
  if (left.length > 0) emitMemberLeft(projectId, conversationId, who);
  evictFromConversation(projectId, conversationId, who);
}

async function spaceConversationId(projectId: string, spaceId: string): Promise<string | null> {
  const [convo] = await getDb().select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.projectId, projectId), eq(conversations.spaceId, spaceId), eq(conversations.type, "space"))).limit(1);
  return convo?.id ?? null;
}

/** Call AFTER a space was deleted: nobody has access to its chat any more, so nobody stays in the room. */
export async function closeSpaceConversationRoom(projectId: string, spaceId: string): Promise<void> {
  const conversationId = await spaceConversationId(projectId, spaceId);
  if (conversationId) closeConversationRoom(conversationId);
}

/** Call AFTER a space membership ended (leave, remove, ban). Does nothing while the person is still in
 *  the space: the owner keeps access without a member row, and someone may have rejoined meanwhile. */
export async function endSpaceConversationAccess(projectId: string, spaceId: string, userId: string): Promise<void> {
  const conversationId = await spaceConversationId(projectId, spaceId);
  if (!conversationId) return;
  const [owned] = await getDb().select({ id: spaces.id }).from(spaces)
    .where(and(eq(spaces.projectId, projectId), eq(spaces.id, spaceId), eq(spaces.userId, userId), isNull(spaces.deletedAt))).limit(1);
  if (owned) return;
  const [member] = await getDb().select({ id: spaceMembers.id }).from(spaceMembers)
    .where(and(
      eq(spaceMembers.projectId, projectId), eq(spaceMembers.spaceId, spaceId),
      eq(spaceMembers.userId, userId), eq(spaceMembers.status, "active"),
    )).limit(1);
  if (member) return;
  await endConversationAccess(projectId, conversationId, userId);
}
