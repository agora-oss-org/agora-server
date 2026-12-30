// Who may use a conversation. The one rule behind the chat routes, the socket's room join, the inbox,
// unread counts and every fan-out (live events and push).
//
// A deleted conversation (deleted_at set), or the chat of a deleted space, is open to nobody, project admins
// included, and every answer about it is the one for a conversation that does not exist. Otherwise everyone needs an ACTIVE conversation_members row. A
// `type = 'space'` conversation needs more: its space exists, is not deleted, and the person owns it or has
// an ACTIVE space_members row. So a conversation_members row that outlived the space membership grants
// nothing, and neither does any row in a space conversation with no space_id (a duplicate detached by
// migration 0068).
//
// Admin rights in a space's conversation come from the space (its owner or admins), never from
// conversation_members.role or created_by_id: whoever opened the chat first gains nothing from it.
//
// The same rule exists in SQL as space_chat_open_to() (migrations 0069, 0075) for semantic search and RLS.
// Change both together.
//
// This file must not import realtime/socket.ts, which imports it.
import { and, count, eq, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { getDb, type Db } from "../db/index.js";
import { chatMessages, conversations, conversationMembers, spaces } from "../db/schema/index.js";

export type ConversationRow = typeof conversations.$inferSelect;
export type ConversationMemberRow = typeof conversationMembers.$inferSelect;
type SpacePostingPermission = (typeof spaces.$inferSelect)["postingPermission"];
type Reader = Pick<Db, "select">; // the request's handle, or a transaction

/** The space's posting rule in a chat's terms. "anyone" is "members": only people in the space get in. */
export const chatPostingPermission = (space: SpacePostingPermission): "members" | "admins" => (space === "admins" ? "admins" : "members");

/** The conversation with the posting rule in force. A space's chat follows its space, so the column on
 *  its own row, written when the chat was created, is never the answer. `spaceRule` comes from the space
 *  row (left join it on `conversations.space_id`). Pure. */
export function withPostingRule(convo: ConversationRow, spaceRule: SpacePostingPermission | null): ConversationRow {
  return convo.type === "space" && spaceRule ? { ...convo, postingPermission: chatPostingPermission(spaceRule) } : convo;
}

/** The member row's user is in the conversation's space, optionally as an admin (owner counts). */
const inSpace = (adminOnly: boolean): SQL => sql`exists (
  select 1 from spaces s
  where s.id = ${conversations.spaceId} and s.project_id = ${conversations.projectId} and s.deleted_at is null
    and (s.user_id = ${conversationMembers.userId} or exists (
      select 1 from space_members sm
      where sm.project_id = s.project_id and sm.space_id = s.id and sm.user_id = ${conversationMembers.userId}
        and sm.status = 'active' ${adminOnly ? sql`and sm.role = 'admin'` : sql``})))`;

/** WHERE condition for any query that reads conversation_members. The query MUST join
 *  `conversations`. Keeps the rows that grant access today. */
export const hasConversationAccess = (): SQL =>
  sql`(${conversations.deletedAt} is null and ${conversationMembers.isActive} and (${conversations.type} <> 'space' or ${inSpace(false)}))`;

// A group that carries a space's id is not the space's chat, and outlives the space.
const live = (deletedAt: SQL | AnyPgColumn, type: SQL | AnyPgColumn, spaceId: SQL | AnyPgColumn): SQL => sql`(${deletedAt} is null and not (${type} = 'space'
  and exists (select 1 from spaces gone where gone.id = ${spaceId} and gone.deleted_at is not null)))`;

/** WHERE condition for any query that reads conversations: neither it is deleted, nor the space whose chat it is.
 *  Says nothing about who may read it. The opposite, for what to hide and move, is in hiddenMessageReasons
 *  (lib/moderation-visibility.ts). */
export const isLiveConversation = (): SQL => live(conversations.deletedAt, conversations.type, conversations.spaceId);

/** The same for any query that reads chat_messages on its own. */
export const inLiveConversation = (): SQL =>
  sql`exists (select 1 from conversations live where live.id = ${chatMessages.conversationId} and ${live(sql`live.deleted_at`, sql`live.type`, sql`live.space_id`)})`;

/** Whether the conversation exists and is not deleted, nor its space, now. For looking again after a write: with a soft
 *  delete no foreign key fails when the conversation went away in between. */
export async function isConversationLive(projectId: string, conversationId: string): Promise<boolean> {
  const [row] = await getDb().select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.projectId, projectId), eq(conversations.id, conversationId), isLiveConversation())).limit(1);
  return !!row;
}

/** The role a member row really carries: derived from the space for a space's conversation, the
 *  stored one otherwise. Same join requirement as {@link hasConversationAccess}. */
export const effectiveRole = () => sql<ConversationMemberRow["role"]>`case
  when ${conversations.type} <> 'space' then ${conversationMembers.role}::text
  when ${inSpace(true)} then 'admin' else 'member' end`;

/** The person's member row with its effective role, or null when they have no access. */
export async function findConversationAccess(projectId: string, conversationId: string, userId: string): Promise<ConversationMemberRow | null> {
  const [row] = await getDb().select({ m: conversationMembers, role: effectiveRole() })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(
      eq(conversationMembers.projectId, projectId),
      eq(conversations.projectId, projectId),
      eq(conversationMembers.conversationId, conversationId),
      eq(conversationMembers.userId, userId),
      hasConversationAccess(),
    )).limit(1);
  return row ? { ...row.m, role: row.role } : null;
}

/** Everyone who has access now: the recipients of a message's live event and push, and of the news that
 *  the conversation is gone (read them before it goes). */
export async function conversationRecipientIds(conversationId: string, db: Reader = getDb()): Promise<string[]> {
  const rows = await db.select({ userId: conversationMembers.userId }).from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(eq(conversationMembers.conversationId, conversationId), hasConversationAccess()));
  return rows.map((r) => r.userId);
}

export async function countConversationMembers(conversationId: string): Promise<number> {
  const [row] = await getDb().select({ n: count() }).from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(eq(conversationMembers.conversationId, conversationId), hasConversationAccess()));
  return row?.n ?? 0;
}
