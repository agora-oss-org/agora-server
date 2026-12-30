// The durable side of the outbound embed throttle (lib/embed-throttle.ts). When a project's write-path
// breaker is tripped, indexContent enqueues the skipped item here instead of dropping it; the drain cron
// replays the backlog into content_embeddings at a deliberately bounded pace (its batch size × cadence),
// so the backfill can never re-blow Voyage even while the live path is still tripped.
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { getDb, resolveDbFor, type Db } from "../db/index.js";
import { chatMessages, contentEmbeddings, conversations, pendingEmbeddings } from "../db/schema/index.js";
import { isLiveConversation } from "./conversation-access.js";
import { embedText, embeddingsEnabled, type SourceType } from "./embeddings.js";
import { env } from "./env.js";
import { logger } from "./logger.js";

let capWarned = false;

/**
 * Record a skipped write-path embed as a durable "needs embedding" flag. Upserts on (sourceType,
 * sourceId) so the latest text wins if the row was edited while paused. When EMBED_THROTTLE_MAX_PENDING
 * is set and the table is at the cap, NEW flags are dropped (logged once) — existing ones still refresh.
 */
export async function enqueuePending(
  projectId: string,
  sourceType: SourceType,
  sourceId: string,
  text: string,
): Promise<void> {
  const cap = env.EMBED_THROTTLE_MAX_PENDING;
  if (cap) {
    const rows = (await getDb().execute(sql`select count(*)::int as n from pending_embeddings`)) as unknown as { n: number }[];
    if (Number(rows[0]?.n ?? 0) >= cap) {
      // At the cap: refresh an already-pending item but never grow the table.
      await getDb().update(pendingEmbeddings).set({ text, createdAt: new Date() })
        .where(and(eq(pendingEmbeddings.sourceType, sourceType), eq(pendingEmbeddings.sourceId, sourceId)));
      if (!capWarned) {
        capWarned = true;
        logger.warn({ cap }, "embed-throttle: pending_embeddings at cap — dropping new flags");
      }
      return;
    }
  }
  await getDb().insert(pendingEmbeddings)
    .values({ projectId, sourceType, sourceId, text })
    .onConflictDoUpdate({
      target: [pendingEmbeddings.sourceType, pendingEmbeddings.sourceId],
      set: { text, projectId, createdAt: new Date() },
    });
}

/** Not deleted by its author, nor its whole conversation, nor the space whose chat it is. `for share` waits for a delete that is under way, so
 *  the answer is never one that delete is about to change after it has already cleared the embeddings
 *  (lib/chat-messages.ts, lib/conversation-membership.ts). Two statements, not a join: a
 *  join would hold both locks at once, taken in either order, and a send locks the conversation and then its
 *  parent message, so the two could deadlock. Here each lock ends with its statement, because the callers pass
 *  a plain handle; never pass a transaction. */
async function isLiveMessage(db: Db, id: string): Promise<boolean> {
  const [msg] = await db.select({ conversationId: chatMessages.conversationId }).from(chatMessages)
    .where(and(eq(chatMessages.id, id), isNull(chatMessages.userDeletedAt))).for("share");
  if (!msg) return false;
  const [convo] = await db.select({ id: conversations.id }).from(conversations)
    .where(and(eq(conversations.id, msg.conversationId), isNull(conversations.deletedAt))).for("share");
  if (!convo) return false;
  // The space last, on its own: a space's delete holds the lock just waited for (deleteSpaceAndCloseChat).
  const [open] = await db.select({ id: conversations.id }).from(conversations).where(and(eq(conversations.id, convo.id), isLiveConversation()));
  return !!open;
}

/** Call after storing an embedding of a message, or its text: both happen in the background, and the message
 *  or its chat may have been deleted meanwhile, after which nothing else would take them away. */
export async function dropIfMessageDeleted(db: Db, id: string): Promise<void> {
  if (await isLiveMessage(db, id)) return;
  for (const t of [contentEmbeddings, pendingEmbeddings]) {
    await db.delete(t).where(and(eq(t.sourceType, "message"), eq(t.sourceId, id)));
  }
}

/**
 * Replay up to `limit` of the oldest pending embeds into content_embeddings, deleting each on success.
 * Deliberately decoupled from the live breaker: the operator bounds the Voyage pace via `limit` and the
 * cron cadence. A deleted chat message is dropped, its words never sent out. No-op when embeddings are
 * disabled. Failures bump `attempts` and stay queued.
 */
export async function drainPendingEmbeddings(limit = 100): Promise<{ drained: number; failed: number }> {
  if (!embeddingsEnabled()) return { drained: 0, failed: 0 };
  const rows = await getDb().select().from(pendingEmbeddings).orderBy(asc(pendingEmbeddings.createdAt)).limit(limit);
  let drained = 0;
  let failed = 0;
  for (const row of rows) {
    const dequeue = () => getDb().delete(pendingEmbeddings)
      .where(and(eq(pendingEmbeddings.sourceType, row.sourceType), eq(pendingEmbeddings.sourceId, row.sourceId)));
    try {
      // Seam: the embedding row belongs to the row's project — write it on that project's
      // handle. Queue bookkeeping below stays on the ambient handle (the queue it was read from).
      const target = await resolveDbFor(row.projectId);
      if (row.sourceType === "message" && !(await isLiveMessage(target, row.sourceId))) {
        await dequeue();
        continue;
      }
      const embedding = await embedText(row.text, "document");
      await target.insert(contentEmbeddings)
        .values({ projectId: row.projectId, sourceType: row.sourceType, sourceId: row.sourceId, embedding })
        .onConflictDoUpdate({
          target: [contentEmbeddings.sourceType, contentEmbeddings.sourceId],
          set: { embedding, updatedAt: new Date() },
        });
      if (row.sourceType === "message") await dropIfMessageDeleted(target, row.sourceId);
      await dequeue();
      drained += 1;
    } catch (e) {
      failed += 1;
      await getDb().update(pendingEmbeddings).set({ attempts: sql`${pendingEmbeddings.attempts} + 1` })
        .where(and(eq(pendingEmbeddings.sourceType, row.sourceType), eq(pendingEmbeddings.sourceId, row.sourceId)))
        .catch(() => {});
      logger.debug({ err: e, sourceType: row.sourceType }, "drainPendingEmbeddings: item failed");
    }
  }
  if (failed) logger.error("draining pending embeddings: some items failed");
  return { drained, failed };
}
