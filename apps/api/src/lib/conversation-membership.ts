// Starting and ending a person's place in a conversation: the row, the live event, and the rooms.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb, type Db } from "../db/index.js";
import { chatMessages, contentEmbeddings, conversations, conversationMembers, pendingEmbeddings, profiles, spaces, spaceMembers } from "../db/schema/index.js";
import { closeConversationRoom, emitConversationDeleted, emitMemberLeft, emitToConversation, evictFromConversation } from "../realtime/socket.js";
import { relocateHiddenFilesAsync } from "./chat-files.js";
import { conversationRecipientIds, isLiveConversation, type ConversationMemberRow } from "./conversation-access.js";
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

/** The space's chat, not a deleted one. */
async function spaceConversationId(tx: Tx, projectId: string, spaceId: string): Promise<string | null> {
  const [convo] = await tx.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.projectId, projectId), eq(conversations.spaceId, spaceId), eq(conversations.type, "space"), isNull(conversations.deletedAt))).limit(1);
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

/** What was made from the words of its messages: the search embeddings, and the text queued for one. */
async function clearDerivedText(tx: Tx, projectId: string, conversationId: string): Promise<void> {
  const messageIds = tx.select({ id: chatMessages.id }).from(chatMessages).where(eq(chatMessages.conversationId, conversationId));
  for (const t of [contentEmbeddings, pendingEmbeddings]) {
    await tx.delete(t).where(and(eq(t.projectId, projectId), eq(t.sourceType, "message"), inArray(t.sourceId, messageIds)));
  }
}

/**
 * Delete a conversation: nobody can open it again, and a new one can take its place. Always soft, whatever
 * CONTENT_DELETE_MODE says: its messages, reactions, members and reports stay as they are, so a moderator can
 * still review what was said, and its files are kept at new addresses (lib/chat-files.ts). What was derived from
 * the words goes, as when one message is deleted (lib/chat-messages.ts). Deleting it again changes and announces nothing.
 */
export async function deleteConversation(projectId: string, conversationId: string): Promise<void> {
  const recipientIds = await getDb().transaction(async (tx) => {
    // The lock comes first. A send that holds the row finishes before this, and one that comes later finds the
    // conversation deleted (lockLiveConversation); it also keeps new members out until the list below is read.
    const [live] = await tx.select({ id: conversations.id }).from(conversations)
      .where(and(eq(conversations.projectId, projectId), eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
      .limit(1).for("update");
    if (!live) return null;
    // Before the write: a deleted conversation gives nobody access.
    const ids = await conversationRecipientIds(conversationId, tx);
    await tx.update(conversations).set({ deletedAt: sql`now()` }).where(eq(conversations.id, live.id));
    await clearDerivedText(tx, projectId, live.id);
    return ids;
  });
  if (!recipientIds) return;
  announceConversationDeleted(projectId, conversationId, recipientIds);
  relocateHiddenFilesAsync({ projectId, conversationId });
}

/** Before inserting a message, in the same transaction: false when the conversation is gone or deleted, or its space. Holds
 *  off a delete until the message is stored. The insert's trigger takes the same lock (it sets
 *  last_message_at), so sends wait for each other no more than they did. */
export async function lockLiveConversation(tx: Tx, projectId: string, conversationId: string): Promise<boolean> {
  const [row] = await tx.select({ type: conversations.type }).from(conversations)
    .where(and(eq(conversations.projectId, projectId), eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
    .limit(1).for("no key update");
  if (row?.type !== "space") return !!row;
  // A statement of its own: the one above may have waited for the space's delete, and still sees the space as it was before.
  const [open] = await tx.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.id, conversationId), isLiveConversation())).limit(1);
  return !!open;
}

/** Soft-delete a space and end its chat, as deleteConversation does: nobody has access to it any more, what was derived
 *  from its words goes, and its files move to new addresses. The chat's own `deleted_at` stays null; every reader asks
 *  for the space's as well (isLiveConversation). One transaction, because a retry after a half-done delete is a 404 and
 *  would never reach the room. */
export async function deleteSpaceAndCloseChat(projectId: string, spaceId: string): Promise<void> {
  const { conversationId, recipientIds } = await getDb().transaction(async (tx) => {
    // The locks come first, the space's before its chat's. The space's keeps anyone from opening its chat for the first
    // time meanwhile (the new row's foreign key waits for it); the chat's is for the same reasons as in deleteConversation.
    const [space] = await tx.select({ id: spaces.id }).from(spaces)
      .where(and(eq(spaces.projectId, projectId), eq(spaces.id, spaceId), isNull(spaces.deletedAt))).limit(1).for("update");
    if (!space) return { conversationId: null, recipientIds: [] };
    const conversationId = await spaceConversationId(tx, projectId, spaceId);
    if (conversationId) await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for("update");
    // Before the write: a deleted space gives nobody access.
    const recipientIds = conversationId ? await conversationRecipientIds(conversationId, tx) : [];
    await tx.update(spaces).set({ deletedAt: new Date() }).where(eq(spaces.id, space.id));
    if (conversationId) await clearDerivedText(tx, projectId, conversationId);
    return { conversationId, recipientIds };
  });
  if (!conversationId) return;
  announceConversationDeleted(projectId, conversationId, recipientIds);
  relocateHiddenFilesAsync({ projectId, conversationId });
}
