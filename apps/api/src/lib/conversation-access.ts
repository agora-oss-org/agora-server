// Who may use a conversation. The one rule behind the chat routes, the socket's room join, the inbox,
// unread counts and every fan-out (live events and push).
//
// Everyone needs an ACTIVE conversation_members row. A `type = 'space'` conversation needs more: its
// space exists, is not deleted, and the person owns it or has an ACTIVE space_members row. So a
// conversation_members row that outlived the space membership grants nothing, and neither does any row
// in a space conversation with no space_id (a duplicate detached by migration 0067).
//
// Admin rights in a space's conversation come from the space (its owner or admins), never from
// conversation_members.role or created_by_id: whoever opened the chat first gains nothing from it.
//
// The same rule exists in SQL as space_chat_open_to() (migration 0068) for semantic search and RLS.
// Change both together.
//
// This file must not import realtime/socket.ts, which imports it.
import { and, count, eq, sql, type SQL } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { conversations, conversationMembers } from "../db/schema/index.js";

export type ConversationMemberRow = typeof conversationMembers.$inferSelect;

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
  sql`(${conversationMembers.isActive} and (${conversations.type} <> 'space' or ${inSpace(false)}))`;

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

/** Everyone who has access now: the recipients of a message's live event and push. */
export async function conversationRecipientIds(conversationId: string): Promise<string[]> {
  const rows = await getDb().select({ userId: conversationMembers.userId }).from(conversationMembers)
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
