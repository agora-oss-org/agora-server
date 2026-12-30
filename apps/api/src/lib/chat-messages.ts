// Chat messages as the SDK's ChatMessage model expects them, and the lookups that tie a message id to
// its conversation.
//
// A message id from a request is only ever resolved INSIDE the conversation the caller was let into
// (findMessage, toggleMessageReaction). Membership of one conversation must say nothing about another.
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { safeGif } from "@agora-server/contract";
import { getDb } from "../db/index.js";
import { chatMessages, chatMessageReactions, contentEmbeddings, conversationMembers, pendingEmbeddings } from "../db/schema/index.js";
import { Errors } from "../http/errors.js";
import { emitMessageChanged } from "../realtime/socket.js";
import { relocateHiddenFilesAsync } from "./chat-files.js";
import { conversationRecipientIds, inLiveConversation } from "./conversation-access.js";
import { logger } from "./logger.js";
import { excludeRemovedSql, shouldHide, type RemovedPolicy } from "./moderation-visibility.js";
import { loadMessageFiles, loadUsers, shapeChatMessage } from "./shape.js";

export type ChatMessageRow = typeof chatMessages.$inferSelect;
export type ShapedMessage = Record<string, unknown>;

/** Who the messages are shaped for: `userReactions` and removed-content visibility depend on it. */
export interface MessageViewer {
  userId: string;
  policy: RemovedPolicy;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A message of a deleted conversation is not found, whatever the caller checked before.
const inConversation = (projectId: string, conversationId: string, messageId: string) => and(
  inLiveConversation(),
  eq(chatMessages.projectId, projectId),
  eq(chatMessages.conversationId, conversationId),
  eq(chatMessages.id, messageId),
);

/** The message, if it belongs to this conversation. A malformed id is simply not found. */
export async function findMessage(projectId: string, conversationId: string, messageId: string): Promise<ChatMessageRow | null> {
  if (!UUID_RE.test(messageId)) return null;
  const [row] = await getDb().select().from(chatMessages).where(inConversation(projectId, conversationId, messageId)).limit(1);
  return row ?? null;
}

/**
 * An author deletes their message. Always soft, whatever CONTENT_DELETE_MODE says: the row and its words stay so a
 * moderator can review them, and the shaper serves none of it (shapeChatMessage). What was derived from the words
 * goes: the search embedding, and the text queued for one. The files are kept at a new address (lib/chat-files.ts).
 *
 * Answers when it was deleted, or null when it already was, which changes nothing.
 */
export async function softDeleteMessage(projectId: string, messageId: string): Promise<Date | null> {
  const deletedAt = await getDb().transaction(async (tx) => {
    // The database's clock, as `created_at` has it: a report compares the two (lib/reports.ts).
    const [row] = await tx.update(chatMessages).set({ userDeletedAt: sql`now()` })
      .where(and(eq(chatMessages.projectId, projectId), eq(chatMessages.id, messageId), isNull(chatMessages.userDeletedAt)))
      .returning({ at: chatMessages.userDeletedAt });
    if (!row) return null;
    for (const t of [contentEmbeddings, pendingEmbeddings]) {
      await tx.delete(t).where(and(eq(t.projectId, projectId), eq(t.sourceType, "message"), eq(t.sourceId, messageId)));
    }
    return row.at;
  });
  if (deletedAt) relocateHiddenFilesAsync({ projectId, messageId });
  return deletedAt;
}

/** WHERE condition for a message an inbox row may show as its `lastMessage`; the newest one that meets it is shown. Thread
 *  replies are out, and what a moderator removed unless the viewer may see it. One its author deleted keeps its place. */
export const mayBeLastMessage = (policy: RemovedPolicy): SQL =>
  and(isNull(chatMessages.parentMessageId), excludeRemovedSql(policy, chatMessages))!;

type AnnouncedMessage = Pick<ChatMessageRow, "id" | "projectId" | "conversationId" | "parentMessageId">;

/** How many newer messages an edited or hidden one may have and an inbox still be told. More than none, because an open inbox shows
 *  the last message it was SENT, which is not always the newest by `created_at`:
 *   - one with a slow upload is announced after a quicker, later one;
 *   - one whose upload failed is stored but never announced;
 *   - the line a closing mediation posts goes to the conversation's room only.
 *  Telling one inbox too many is harmless (only people with access are told, and a client matches on the message's id);
 *  one too few leaves the old words there. */
export const INBOX_NEWER_LIMIT = 5;

/** Whether an open inbox row may be showing this message: fewer than INBOX_NEWER_LIMIT that members could see there came
 *  after it. Compared in SQL, because a JS date drops the microseconds. */
async function mayBeShownInInbox(msg: AnnouncedMessage): Promise<boolean> {
  if (msg.parentMessageId) return false;
  const newer = await getDb().select({ id: chatMessages.id }).from(chatMessages).where(and(
    eq(chatMessages.conversationId, msg.conversationId),
    mayBeLastMessage({ privileged: false }),
    sql`${chatMessages.createdAt} > (select this.created_at from chat_messages this where this.id = ${msg.id}::uuid)`,
  )).limit(INBOX_NEWER_LIMIT);
  return newer.length < INBOX_NEWER_LIMIT;
}

function logAnnounceFailure(what: string, err: unknown): void {
  logger.error(what);
  // Not the error itself: a failed query names its parameters.
  logger.debug({ name: (err as Error | undefined)?.name }, what);
}

/** Whose inboxes to tell of a change to this message: everyone with access when a row may show it, otherwise nobody.
 *  Nobody either when it can't be found out. Never throws. */
async function inboxesShowing(msg: AnnouncedMessage): Promise<string[]> {
  try {
    return (await mayBeShownInInbox(msg)) ? await conversationRecipientIds(msg.conversationId) : [];
  } catch (err) {
    logAnnounceFailure("chat: finding the inboxes that show a changed message failed", err);
    return [];
  }
}

/**
 * Tell people a message was edited, with its new words. Call it after the commit. It goes where announceMessageHidden
 * sends a hidden one: the conversation's room, and for one of the newest messages the own room of everyone with access.
 *
 * Meanwhile the message can be edited again, or hidden, and its words must not follow the event that hid it. So it is
 * read again last, and what goes out is what it says then. Nothing goes out when it is hidden by then, nor when it can't
 * be read: a missed edit is repaired by a refetch, words sent after a delete are not. This narrows that race; it does
 * not close it.
 *
 * Never throws: the edit is stored either way. When only the inboxes can't be found, the conversation's room is told.
 */
export async function announceMessageEdited(edited: AnnouncedMessage): Promise<void> {
  const inboxes = await inboxesShowing(edited);
  let msg: ChatMessageRow | null;
  try {
    msg = await findMessage(edited.projectId, edited.conversationId, edited.id);
  } catch (err) {
    logAnnounceFailure("chat: reading an edited message again failed, so the edit is not announced", err);
    return;
  }
  if (!msg || msg.userDeletedAt || msg.moderationStatus === "removed") return;
  emitMessageChanged(msg.conversationId, msg.projectId, inboxes, "message:updated", {
    messageId: msg.id, conversationId: msg.conversationId, content: msg.content, gif: safeGif(msg.gif),
    mentions: msg.mentions, metadata: msg.metadata as Record<string, unknown>, editedAt: msg.editedAt,
  });
}

/**
 * Tell people a message is hidden, by ids only: `message:deleted` when its author deleted it (`userDeletedAt` given),
 * `message:removed` when a moderator removed it. Call it after the commit, on every path that hides one.
 *
 * It goes to the conversation's room, and for one of the newest messages also to the own room of everyone with access:
 * their inbox may show its words, and an inbox is not in the conversation's room. Not for an older one, which no inbox
 * shows: a big space must not send every delete to every member.
 *
 * Never throws: the message is hidden either way. When the lookup fails, the conversation's room is still told.
 */
export async function announceMessageHidden(msg: AnnouncedMessage, userDeletedAt?: Date): Promise<void> {
  const inboxes = await inboxesShowing(msg);
  const ids = { messageId: msg.id, conversationId: msg.conversationId };
  if (userDeletedAt) emitMessageChanged(msg.conversationId, msg.projectId, inboxes, "message:deleted", { ...ids, userDeletedAt });
  else emitMessageChanged(msg.conversationId, msg.projectId, inboxes, "message:removed", ids);
}

/** WHERE condition for an unread message, the one behind both the inbox and the total badge: someone
 *  else's, not deleted, not removed, top-level, newer than the member's read position. Thread replies are
 *  out because the SDK marks up to the newest message of the main list: a later reply could never be
 *  cleared. The query MUST join `conversation_members`. Compared in SQL, because a JS date drops the
 *  microseconds and the last message read would count as unread again. */
export const isUnread = (): SQL => and(
  isNull(chatMessages.userDeletedAt),
  isNull(chatMessages.parentMessageId),
  excludeRemovedSql({ privileged: false }, chatMessages),
  sql`${chatMessages.userId} is distinct from ${conversationMembers.userId}`,
  sql`(${conversationMembers.lastReadAt} is null or ${chatMessages.createdAt} > ${conversationMembers.lastReadAt})`,
)!;

/** Move the person's read position to this message, or to now without one. It never moves back: an older
 *  message marked late (a second device) must not make read messages unread. False when the message is
 *  not in this conversation. */
export async function markRead(projectId: string, conversationId: string, userId: string, messageId?: string): Promise<boolean> {
  if (messageId !== undefined && !(await findMessage(projectId, conversationId, messageId))) return false;
  const upTo = messageId === undefined ? sql`now()`
    : sql`(select ${chatMessages.createdAt} from ${chatMessages} where ${inConversation(projectId, conversationId, messageId)})`;
  await getDb().update(conversationMembers).set({ lastReadAt: sql`greatest(${conversationMembers.lastReadAt}, ${upTo})` })
    .where(and(
      eq(conversationMembers.projectId, projectId),
      eq(conversationMembers.conversationId, conversationId),
      eq(conversationMembers.userId, userId),
    ));
  return true;
}

/** Emojis the user has reacted with, grouped per message. */
async function loadUserReactions(messageIds: string[], userId: string): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (messageIds.length === 0) return map;
  const rows = await getDb().select({ messageId: chatMessageReactions.messageId, emoji: chatMessageReactions.emoji })
    .from(chatMessageReactions)
    .where(and(eq(chatMessageReactions.userId, userId), inArray(chatMessageReactions.messageId, messageIds)))
    .orderBy(asc(chatMessageReactions.createdAt));
  for (const r of rows) map.set(r.messageId, [...(map.get(r.messageId) ?? []), r.emoji]);
  return map;
}

/**
 * Shape rows with `user`, `files`, `userReactions` and, one level deep, `quotedMessage` / `parentMessage`.
 * At most four queries however many rows there are. The rows may span conversations (the inbox).
 *
 * A quoted or parent message goes through the same shaper as any other, and is null when the list would
 * not show it to this viewer: removed by a moderator, gone, in a deleted conversation (which only `review`
 * reads), or (an id stored before ids were checked) from another conversation.
 *
 * `review` keeps the content, but not the files, of the rows themselves when their author has deleted them. It is for the
 * report view alone (lib/reports.ts, which lists the files without an address) and never reaches a quote or parent, which nobody reported.
 */
export async function hydrateMessages(
  projectId: string, rows: ChatMessageRow[], viewer: MessageViewer, { review = false }: { review?: boolean } = {},
): Promise<ShapedMessage[]> {
  if (rows.length === 0) return [];
  const linkedIds = [...new Set(rows.flatMap((r) => [r.quotedMessageId, r.parentMessageId]).filter((id): id is string => !!id))];
  const linked = linkedIds.length === 0 ? [] : await getDb().select().from(chatMessages).where(and(
    eq(chatMessages.projectId, projectId),
    inArray(chatMessages.id, linkedIds),
    inArray(chatMessages.conversationId, [...new Set(rows.map((r) => r.conversationId))]),
    inLiveConversation(),
    excludeRemovedSql(viewer.policy, chatMessages),
  ));
  const linkedById = new Map(linked.map((r) => [r.id, r]));

  const all = [...rows, ...linked];
  const ids = [...new Set(all.map((r) => r.id))];
  const [users, files, reactions] = await Promise.all([
    loadUsers(projectId, all.map((r) => r.userId)),
    loadMessageFiles(projectId, ids),
    loadUserReactions(ids, viewer.userId),
  ]);

  const shape = (r: ChatMessageRow, links: { quotedMessage?: ShapedMessage | null; parentMessage?: ShapedMessage | null; review?: boolean } = {}) =>
    shapeChatMessage(r, {
      user: (r.userId && users.get(r.userId)) || null,
      userReactions: reactions.get(r.id) ?? [],
      ...(files.has(r.id) ? { files: files.get(r.id) } : {}),
      ...links,
    });
  const link = (r: ChatMessageRow, id: string | null): ShapedMessage | null => {
    const target = id ? linkedById.get(id) : undefined;
    return target && target.conversationId === r.conversationId ? shape(target) : null;
  };
  return rows.map((r) => shape(r, { quotedMessage: link(r, r.quotedMessageId), parentMessage: link(r, r.parentMessageId), review }));
}

/** The copy of a hydrated message that may go to everyone in the room and to webhooks: nobody's
 *  `userReactions`, and no moderator-removed quote or parent (a project admin's own copy has them). A deep
 *  copy, because the response is stamped with the caller's space reputation afterwards. Pure. */
export function forEveryone(message: ShapedMessage): ShapedMessage {
  const copy = structuredClone(message);
  copy.userReactions = [];
  for (const key of ["quotedMessage", "parentMessage"] as const) {
    const linked = copy[key] as ShapedMessage | null | undefined;
    if (!linked) continue;
    if (linked.moderationStatus === "removed") copy[key] = null;
    else linked.userReactions = [];
  }
  return copy;
}

/** The page's cursors, null on an empty page. `messages` is sorted by createdAt, either way. Pure. */
export function messageCursors(messages: ShapedMessage[]): { oldestCreatedAt: string | null; newestCreatedAt: string | null } {
  if (messages.length === 0) return { oldestCreatedAt: null, newestCreatedAt: null };
  const [oldest, newest] = [messages[0]!.createdAt as string, messages[messages.length - 1]!.createdAt as string].sort();
  return { oldestCreatedAt: oldest!, newestCreatedAt: newest! };
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
/** Whether a reaction may be ADDED: exactly one visible character, multi-codepoint emoji included. The cap
 *  is on code points, because one character can carry any number of combining marks. Pure. */
export function isReactionEmoji(s: string): boolean {
  return [...s].length <= 10 && [...graphemes.segment(s)].length === 1 && /[^\p{Cc}\p{Cf}\p{Cs}\p{Z}\p{M}]/u.test(s);
}

const invalidEmoji = () => Errors.badRequest("chat/invalid-emoji", "Emoji must be exactly one character", "emoji");

export interface ReactionToggle {
  reactionCounts: Record<string, number>;
  userReactions: string[];
  delta: 1 | -1;
}

/**
 * Add the user's reaction, or take it back. Null when the message is not in this conversation, is removed
 * and the viewer may not see it, or (adding only) was deleted by its author.
 *
 * The emoji rule is for adding only: reactions from before it (":fire:") can still be taken back.
 *
 * The message row is locked first, so two toggles at once run one after the other: the reaction rows and
 * the denormalized counts can't disagree, and the second never hits the unique constraint.
 */
export async function toggleMessageReaction(
  projectId: string, conversationId: string, messageId: string, emoji: string, viewer: MessageViewer,
): Promise<ReactionToggle | null> {
  if (emoji.includes("\0")) throw invalidEmoji(); // Postgres can't take it even as a parameter
  if (!UUID_RE.test(messageId)) return null;
  return getDb().transaction(async (tx) => {
    const [msg] = await tx.select({ id: chatMessages.id, moderationStatus: chatMessages.moderationStatus, userDeletedAt: chatMessages.userDeletedAt }).from(chatMessages)
      .where(inConversation(projectId, conversationId, messageId)).limit(1).for("no key update");
    if (!msg || shouldHide(viewer.policy, msg.moderationStatus)) return null;

    const mine = and(eq(chatMessageReactions.messageId, msg.id), eq(chatMessageReactions.userId, viewer.userId));
    const takenBack = await tx.delete(chatMessageReactions).where(and(mine, eq(chatMessageReactions.emoji, emoji)))
      .returning({ id: chatMessageReactions.id });
    const delta = takenBack.length > 0 ? -1 : 1;
    if (delta === 1) {
      if (msg.userDeletedAt) return null;
      if (!isReactionEmoji(emoji)) throw invalidEmoji();
      await tx.insert(chatMessageReactions).values({ projectId, messageId: msg.id, userId: viewer.userId, emoji });
    }

    // Maintain the denormalized emoji->count map; drop the key when it hits 0.
    const next = sql`greatest(0, coalesce((${chatMessages.reactionCounts}->>${emoji}::text)::int, 0) + ${delta}::int)`;
    const [row] = await tx.update(chatMessages).set({
      reactionCounts: sql`case when ${next} = 0
        then ${chatMessages.reactionCounts} - ${emoji}::text
        else jsonb_set(${chatMessages.reactionCounts}, array[${emoji}]::text[], to_jsonb(${next})) end`,
    }).where(eq(chatMessages.id, msg.id)).returning({ reactionCounts: chatMessages.reactionCounts });
    const reactions = await tx.select({ emoji: chatMessageReactions.emoji }).from(chatMessageReactions)
      .where(mine).orderBy(asc(chatMessageReactions.createdAt));
    return { reactionCounts: (row?.reactionCounts as Record<string, number>) ?? {}, userReactions: reactions.map((r) => r.emoji), delta };
  });
}
