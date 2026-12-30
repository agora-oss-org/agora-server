// Read-path enforcement for moderation-"removed" content. Removed entities/comments must not reach
// normal readers: they're excluded from list queries (excludeRemovedSql) and 404 on single reads
// (shouldHide) — "hide completely" is the only behavior. Operators bypass entirely (they review
// removed content via the admin queue).
import type { Context } from "hono";
import { or, isNull, ne, sql, type SQL } from "drizzle-orm";
import type { Variables } from "../http/context.js";
import { entities, comments, chatMessages, conversations, spaces } from "../db/schema/index.js";
import { isProjectAdmin } from "./project-roles.js";

type Ctx = Context<{ Variables: Variables }>;

export interface RemovedPolicy {
  privileged: boolean; // operator → sees removed content (for review); skips all gating
}

/** Resolve the per-request removed-content policy (whether the caller is privileged). */
export async function removedPolicy(c: Ctx): Promise<RemovedPolicy> {
  return { privileged: c.var.auth ? isProjectAdmin(c.var.auth) : false };
}

/**
 * SQL to exclude moderation-removed rows from a list query — unless the viewer is privileged. Returns
 * undefined for operators so the caller can `if (cond) conds.push(cond)`. `<> 'removed'` alone would
 * drop NULLs, hence the OR.
 */
export function excludeRemovedSql(
  p: RemovedPolicy,
  table: typeof entities | typeof comments | typeof chatMessages,
): SQL | undefined {
  if (p.privileged) return undefined;
  return or(isNull(table.moderationStatus), ne(table.moderationStatus, "removed"));
}

/** Why a chat message is shown to nobody any more: it was deleted by its author or removed by a moderator, its
 *  conversation was deleted, or the space whose chat it is in was. Each has a partial index (0077), so a query looking
 *  for hidden messages runs once per reason: an OR over three tables could use none of them. None is ever null. The
 *  query MUST join `conversations`. The twin for RLS is private.is_hidden_chat_message() (0077). */
export const hiddenMessageReasons = (): [SQL, SQL, SQL] => [
  sql`(${chatMessages.userDeletedAt} is not null or (${chatMessages.moderationStatus} is not null and ${chatMessages.moderationStatus} = 'removed'))`,
  sql`${conversations.deletedAt} is not null`,
  // Only its own chat: a group that carries a space's id outlives the space.
  sql`(${conversations.type} = 'space' and exists (select 1 from ${spaces} where ${spaces.id} = ${conversations.spaceId} and ${spaces.deletedAt} is not null))`,
];

/** Any of them, as one WHERE condition that can be negated. */
export const isHiddenMessage = (): SQL => sql`(${sql.join(hiddenMessageReasons(), sql` or `)})`;

/** True when a single removed item should 404 for this viewer (non-privileged). */
export function shouldHide(p: RemovedPolicy, moderationStatus: string | null | undefined): boolean {
  return !p.privileged && moderationStatus === "removed";
}
