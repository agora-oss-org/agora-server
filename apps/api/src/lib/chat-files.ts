// Moving the stored files of a hidden chat message to a new address.
//
// The bucket is public-read, so a file's address is its only lock, and everyone in the chat was given it. When a
// message is deleted by its author, removed by a moderator, or goes with its whole chat, each stored object (the
// original and every variant) moves to a random key that nobody is ever told: loadMessageFiles (lib/shape.ts)
// serves no file of a hidden message, before the move or after it.
//
// The `files` row records the move (migration 0076). The new keys are written to `relocation` first, then the
// objects move, then the row points at them and `relocated_at` is set. An attempt that stops anywhere in between is
// finished by the next with the same keys, and two at once end the same way. What was not moved is found by query,
// so nothing is lost with the process: POST /internal/cron/relocate-chat-files (apps/api/crontab, every 5 minutes)
// or scripts/relocate-chat-files.mjs picks it up.
//
// Never log a key or an address here, at any level, nor a raw error, which can carry one.
import { randomBytes } from "node:crypto";
import { context, createContextKey } from "@opentelemetry/api";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { chatMessages, conversations, files } from "../db/schema/index.js";
import { logger } from "./logger.js";
import { isHiddenMessage } from "./moderation-visibility.js";
import { fileObjectKeys, type FileRowLike } from "./storage-cleanup.js";
import { getStorage, type StorageProvider } from "./storage/index.js";

/** What to look through: one message, one conversation, or everything. */
export type HiddenFilesScope = { projectId: string; messageId: string } | { projectId: string; conversationId: string } | null;

const BATCH = 100;
const AT_ONCE = 4;

/** 256 random bits and nothing else: no project, file or name, not even the extension. The object keeps its
 *  content type. The folder can't meet an upload's key, which always starts with the project's id. */
export const newFileKey = (): string => `withheld/${randomBytes(32).toString("hex")}`;

/** The key of the original. `original_path` is a full address, and Supabase percent-encodes the key in it, so
 *  the decoded form is taken when that is what the store would turn into this address. Null when there is none. */
export function originalKey(row: Pick<FileRowLike, "projectId" | "originalPath">, store: Pick<StorageProvider, "publicUrl">): string | null {
  const at = row.originalPath.indexOf(`${row.projectId}/`);
  if (at < 0) return null;
  const key = row.originalPath.slice(at);
  let decoded: string;
  try { decoded = decodeURI(key); } catch { return key; }
  return decoded !== key && store.publicUrl(decoded).endsWith(`/${key}`) ? decoded : key;
}

/** The row's `image` with every moved variant at its new key and address. Pure. */
export function relocatedImage(image: unknown, moves: Record<string, string>, publicUrl: (key: string) => string): unknown {
  const variants = (image as { variants?: Record<string, { path?: string }> } | null)?.variants;
  if (!variants) return image;
  return {
    ...(image as object),
    variants: Object.fromEntries(Object.entries(variants).map(([name, v]) => {
      const to = v?.path ? moves[v.path] : undefined;
      return [name, to ? { ...v, path: to, publicPath: publicUrl(to) } : v];
    })),
  };
}

// The key OpenTelemetry's own suppressTracing() sets. A span of a storage request would carry the object's address.
const SUPPRESS_TRACING = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");
const untraced = <T>(run: () => Promise<T>): Promise<T> => context.with(context.active().setValue(SUPPRESS_TRACING, true), run);

/** Move one file. Throws when it could not be finished; the row then still says so. */
async function relocateFile(id: string): Promise<void> {
  const notMoved = and(eq(files.id, id), isNull(files.relocatedAt));
  const [row] = await getDb().select().from(files).where(notMoved);
  if (!row) return; // another run was faster
  const store = getStorage();
  const original = originalKey(row, store);
  const keys = original ? new Set([original, ...fileObjectKeys({ ...row, originalPath: "" })]) : new Set<string>();
  const fresh = Object.fromEntries([...keys].map((key) => [key, newFileKey()]));
  // The first attempt's keys stand. The write also moves the row to the back of the queue (`updated_at`), so files
  // that keep failing never hold up the others.
  const [claimed] = await getDb().update(files)
    .set({ relocation: sql`coalesce(${files.relocation}, ${JSON.stringify(fresh)}::jsonb)` })
    .where(notMoved).returning({ moves: files.relocation });
  if (!claimed) return;
  const moves = claimed.moves as Record<string, string>;
  const to = original ? moves[original] : undefined;
  if (!original || !to) throw new Error("the file's key can't be told from its row");

  let absent = false;
  for (const [from, dest] of Object.entries(moves)) {
    if (!(await untraced(() => store.move(from, dest)))) absent = true;
  }
  // On a later attempt that is an object the earlier one moved. On the first, the store never had it: the file was
  // lost, or it is in a store this deployment no longer uses, where its old address may still open.
  if (absent && moves[original] === fresh[original]) logger.warn("a hidden chat message's file was not in storage");
  await getDb().update(files).set({
    originalPath: store.publicUrl(to), image: relocatedImage(row.image, moves, (key) => store.publicUrl(key)),
    relocation: null, relocatedAt: sql`now()`,
  }).where(notMoved);
}

/**
 * Move the files in `scope` that belong to a hidden message and have not moved yet, up to `limit`, a few at a time.
 * Safe to repeat and to run twice at once. A failure leaves that file for the next run.
 *
 * A file that is also attached to a post, comment, space or event stays: it is shown there, by its address.
 */
export async function relocateHiddenFiles(scope: HiddenFilesScope = null, limit = BATCH): Promise<{ moved: number; failed: number }> {
  const rows = await getDb().select({ id: files.id }).from(files)
    .innerJoin(chatMessages, eq(chatMessages.id, files.chatMessageId))
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(and(
      isNotNull(files.chatMessageId), isNull(files.relocatedAt), isHiddenMessage(),
      isNull(files.entityId), isNull(files.commentId), isNull(files.spaceId), isNull(files.eventId),
      scope ? eq(files.projectId, scope.projectId) : undefined,
      scope && "messageId" in scope ? eq(chatMessages.id, scope.messageId) : undefined,
      scope && "conversationId" in scope ? eq(chatMessages.conversationId, scope.conversationId) : undefined,
    )).orderBy(asc(files.updatedAt)).limit(limit);
  let moved = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i += AT_ONCE) {
    const results = await Promise.allSettled(rows.slice(i, i + AT_ONCE).map((r) => relocateFile(r.id)));
    for (const r of results) {
      if (r.status === "fulfilled") { moved += 1; continue; }
      failed += 1;
      const err = r.reason as { name?: string; statusCode?: string; code?: string } | undefined;
      logger.debug({ name: err?.name, code: err?.statusCode ?? err?.code }, "moving a hidden chat message's file failed");
    }
  }
  if (failed) logger.error("moving hidden chat messages' files failed for some; the next run tries again");
  return { moved, failed };
}

/** Call after the write that hid the message or conversation has committed. Returns at once and never throws. */
export function relocateHiddenFilesAsync(scope: NonNullable<HiddenFilesScope>): void {
  void (async () => {
    // Batch after batch, until one is not full or moves nothing.
    for (;;) {
      const { moved, failed } = await relocateHiddenFiles(scope);
      if (moved === 0 || moved + failed < BATCH) return;
    }
  })().catch((err: unknown) => {
    logger.error("looking for hidden chat messages' files failed; the next run tries again");
    logger.debug({ name: (err as Error | undefined)?.name }, "looking for hidden chat messages' files failed");
  });
}
