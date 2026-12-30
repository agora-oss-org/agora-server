// Starting and ending a person's place in a conversation: the row, the live event, and the rooms.
import { and, eq, isNull } from "drizzle-orm";
import { getDb, type Db } from "../db/index.js";
import { conversations, conversationMembers, profiles, spaces, spaceMembers } from "../db/schema/index.js";
import { closeConversationRoom, emitConversationDeleted, emitMemberLeft, emitToConversation, evictFromConversation } from "../realtime/socket.js";
import { conversationRecipientIds, type ConversationMemberRow } from "./conversation-access.js";
import { shapeConversationMember, shapeUser } from "./shape.js";

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Tell the room someone joined; returns the shaped member (with `user`) for the caller's own reply. */
export async function announceMemberJoined(row: ConversationMemberRow) {
  const [p] = await getDb().select().from(profiles).where(eq(profiles.id, row.userId)).limit(1);
  const member = shapeConversationMember(row, p ? shapeUser(p) : null);
  emitToConversation(row.conversationId, "member:joined", { conversationId: row.conversationId, member });
  return member;
}

/** The live half of ending access. Synchronous on purpose: callers run it straight after their write, with
 *  no query in between that could fail and leave the person's socket in the room. The event goes out only
 *  when the row was active; the sockets always leave (a row can be inactive while one is still there). */
function announceMemberLeft(projectId: string, conversationId: string, userId: string, wasActive: boolean): void {
  if (wasActive) emitMemberLeft(projectId, conversationId, userId);
  evictFromConversation(projectId, conversationId, userId);
}

const deactivate = (db: Db | Tx, projectId: string, conversationId: string, userId: string) =>
  db.update(conversationMembers).set({ isActive: false, leftAt: new Date() })
    .where(and(
      eq(conversationMembers.projectId, projectId),
      eq(conversationMembers.conversationId, conversationId),
      eq(conversationMembers.userId, userId),
      eq(conversationMembers.isActive, true),
    )).returning({ userId: conversationMembers.userId });

/** End someone's access: row inactive, `member:left` to the room and to them, their sockets out of the
 *  room. Safe to repeat. */
export async function endConversationAccess(projectId: string, conversationId: string, userId: string): Promise<void> {
  const [left] = await deactivate(getDb(), projectId, conversationId, userId);
  // The id as stored, not as it arrived in a URL: rooms are matched by text.
  announceMemberLeft(projectId, conversationId, left?.userId ?? userId, !!left);
}

async function spaceConversationId(tx: Tx, projectId: string, spaceId: string): Promise<string | null> {
  const [convo] = await tx.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.projectId, projectId), eq(conversations.spaceId, spaceId), eq(conversations.type, "space"))).limit(1);
  return convo?.id ?? null;
}

/** Still in the space: its owner (who needs no member row), or an active member. */
async function isInSpace(tx: Tx, projectId: string, spaceId: string, userId: string): Promise<boolean> {
  const [owned] = await tx.select({ id: spaces.id }).from(spaces)
    .where(and(eq(spaces.projectId, projectId), eq(spaces.id, spaceId), eq(spaces.userId, userId), isNull(spaces.deletedAt))).limit(1);
  if (owned) return true;
  const [member] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .where(and(
      eq(spaceMembers.projectId, projectId), eq(spaceMembers.spaceId, spaceId),
      eq(spaceMembers.userId, userId), eq(spaceMembers.status, "active"),
    )).limit(1);
  return !!member;
}

/** Leave, remove and ban. `write` changes space_members; the chat row changes in the same transaction, so
 *  either both ended or neither did and the caller can retry. Everything the live half needs is read
 *  before the commit. `write` must use the `tx` it is given. */
export async function endSpaceMembership<T>(projectId: string, spaceId: string, userId: string, write: (tx: Tx) => Promise<T>): Promise<T> {
  const { result, conversationId, wasActive } = await getDb().transaction(async (tx) => {
    const result = await write(tx);
    const id = await spaceConversationId(tx, projectId, spaceId);
    if (!id || (await isInSpace(tx, projectId, spaceId, userId))) return { result, conversationId: null, wasActive: false };
    const left = await deactivate(tx, projectId, id, userId);
    return { result, conversationId: id, wasActive: left.length > 0 };
  });
  if (conversationId) announceMemberLeft(projectId, conversationId, userId, wasActive);
  return result;
}

/** The live half of a conversation ending for everyone: the room and each person who had access are told
 *  once, by id only, and the room is emptied. Synchronous for the same reason as announceMemberLeft. */
function announceConversationDeleted(projectId: string, conversationId: string, recipientIds: string[]): void {
  emitConversationDeleted(projectId, conversationId, recipientIds);
  closeConversationRoom(conversationId);
}

/** Delete a conversation. Who had access is read first: afterwards there is nothing left to read. */
export async function deleteConversation(projectId: string, conversationId: string): Promise<void> {
  const recipientIds = await conversationRecipientIds(conversationId);
  await getDb().delete(conversations).where(and(eq(conversations.projectId, projectId), eq(conversations.id, conversationId)));
  announceConversationDeleted(projectId, conversationId, recipientIds);
}

/** Soft-delete a space and end its chat: nobody has access to it any more. One transaction, because a
 *  retry after a half-done delete is a 404 and would never reach the room. */
export async function deleteSpaceAndCloseChat(projectId: string, spaceId: string): Promise<void> {
  const { conversationId, recipientIds } = await getDb().transaction(async (tx) => {
    // Before the write: a deleted space gives nobody access.
    const existing = await spaceConversationId(tx, projectId, spaceId);
    const recipientIds = existing ? await conversationRecipientIds(existing, tx) : [];
    await tx.update(spaces).set({ deletedAt: new Date() }).where(and(eq(spaces.projectId, projectId), eq(spaces.id, spaceId)));
    // Again after it: someone may have opened the chat for the first time in between.
    return { conversationId: await spaceConversationId(tx, projectId, spaceId), recipientIds };
  });
  if (conversationId) announceConversationDeleted(projectId, conversationId, recipientIds);
}
