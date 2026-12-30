// Moving the stored files of a hidden chat message to a new address.
//
// The bucket is public-read, so a file's address is its only lock, and everyone in the chat was given it. When a
// message is deleted by its author, removed by a moderator, or goes with its whole chat or space, each stored object (the
// original and every variant) moves to a random key that nobody is ever told: loadMessageFiles (lib/shape.ts)
// serves no file of a hidden message, before the move or after it.
//
// The `files` row records the move (migration 0076). The new keys are written to `relocation` first, then the
// objects move, then the row points at them and `relocated_at` is set. An attempt that stops anywhere in between is
// finished by the next with the same keys, and two at once end the same way. What was not moved is found by query,
// so nothing is lost with the process: POST /internal/cron/relocate-chat-files (apps/api/crontab, every 5 minutes)
// or scripts/relocate-chat-files.mjs picks it up.
//
// Only an object known to be at its new key has moved. One that is at neither key leaves the row as it was, with its
// old address on record, and sets `relocation_missing_at` (0077): no run tries it again until someone clears that.
//
// The one way to such a file is openMessageFile(), which gives its bytes and never its address: for whoever handles a
// report on the message (lib/reports.ts).
//
// Never log a key or an address here, at any level, nor a raw error, which can carry one.
import { randomBytes } from "node:crypto";
import { context, createContextKey } from "@opentelemetry/api";
import { and, asc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { union } from "drizzle-orm/pg-core";
import { getDb } from "../db/index.js";
import { chatMessages, conversations, files } from "../db/schema/index.js";
import { logger } from "./logger.js";
import { hiddenMessageReasons } from "./moderation-visibility.js";
import { MOVED_KEY, variantKeys, type FileRowLike } from "./storage-cleanup.js";
import { getStorage, type StorageProvider, type StoredObject } from "./storage/index.js";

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

/** The key to move for a recorded one: what the store made of it at upload. Null when that is not this file's own object.
 *  The name in an old key could be the client's, and one with "/../" in it leads to another file. */
export function objectKey(row: { id: string }, key: string, store: Pick<StorageProvider, "storedKey">): string | null {
  const stored = store.storedKey ? store.storedKey(key) : key;
  if (stored === key || stored === null) return stored;
  const at = key.indexOf(row.id);
  return at >= 0 && stored.startsWith(key.slice(0, at + row.id.length)) ? stored : null;
}

/** Move one file. "missing": an object of it is at neither its old key nor its new one, so the row keeps its old address,
 *  its unfinished `relocation`, and no later run tries again. Throws when it could not be finished; a later run does. */
async function relocateFile(id: string, signal: AbortSignal, expired: Promise<never>): Promise<"moved" | "missing"> {
  const notMoved = and(eq(files.id, id), isNull(files.relocatedAt));
  const [row] = await getDb().select().from(files).where(notMoved);
  if (!row) return "moved"; // another run was faster
  const missing = async (): Promise<"missing"> => {
    await getDb().update(files).set({ relocationMissingAt: sql`now()` }).where(notMoved);
    return "missing";
  };
  const store = getStorage();
  const original = originalKey(row, store);
  if (!original) return missing();
  // Two recorded keys can be one object, which then needs one new key.
  const fresh: Record<string, string> = {};
  const byObject = new Map<string, string>();
  for (const key of [original, ...variantKeys(row)]) {
    const object = objectKey(row, key, store) ?? key;
    if (!byObject.has(object)) byObject.set(object, newFileKey());
    fresh[key] = byObject.get(object)!;
  }
  // The first attempt's keys stand. The write also moves the row to the back of the queue (`updated_at`), so files
  // that keep failing never hold up the others.
  const [claimed] = await getDb().update(files)
    .set({ relocation: sql`coalesce(${files.relocation}, ${JSON.stringify(fresh)}::jsonb)` })
    .where(notMoved).returning({ moves: files.relocation });
  if (!claimed) return "moved";
  const moves = claimed.moves as Record<string, string>;
  const to = moves[original];
  if (!to) return missing();

  let absent = false;
  const seen = new Set<string>();
  for (const [from, dest] of Object.entries(moves)) {
    const object = objectKey(row, from, store);
    if (object === null) { absent = true; continue; }
    if (seen.has(object)) continue;
    seen.add(object);
    if (!(await Promise.race([untraced(() => store.move(object, dest, signal)), expired]))) absent = true;
  }
  if (absent) return missing();
  await getDb().update(files).set({
    originalPath: store.publicUrl(to), image: relocatedImage(row.image, moves, (key) => store.publicUrl(key)),
    relocation: null, relocatedAt: sql`now()`, relocationMissingAt: null,
  }).where(notMoved);
  return "moved";
}

/** relocateFile(), given up after `ms`: a store that never answers must not keep a run, or its requests, alive. */
async function relocateFileWithin(id: string, ms: number): Promise<"moved" | "missing"> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(Object.assign(new Error("storage did not answer in time"), { name: "TimeoutError" })); abort.abort(); }, ms);
  });
  expired.catch(() => {}); // it may fire while the database is being asked
  try { return await relocateFile(id, abort.signal, expired); } finally { clearTimeout(timer); }
}

/** The files in `scope` that belong to a hidden message and are still to be moved, longest waiting first. */
async function dueFiles(scope: HiddenFilesScope, limit: number): Promise<{ id: string }[]> {
  const due = (reason: SQL) => getDb().select({ id: files.id, updatedAt: files.updatedAt }).from(files)
    .innerJoin(chatMessages, eq(chatMessages.id, files.chatMessageId))
    .innerJoin(conversations, eq(conversations.id, chatMessages.conversationId))
    .where(and(
      isNotNull(files.chatMessageId), isNull(files.relocatedAt), isNull(files.relocationMissingAt), reason,
      scope ? eq(files.projectId, scope.projectId) : undefined,
      scope && "messageId" in scope ? eq(chatMessages.id, scope.messageId) : undefined,
      scope && "conversationId" in scope ? eq(chatMessages.conversationId, scope.conversationId) : undefined,
    ));
  const [own, chats, spaces] = hiddenMessageReasons();
  return union(due(own), due(chats), due(spaces)).orderBy(asc(files.updatedAt)).limit(limit);
}

/** Whether a run has left files for the next one: its limit or its time was up, or a move failed. */
export const hiddenFilesLeft = async (): Promise<boolean> => (await dueFiles(null, 1)).length > 0;

export type RelocateResult = { moved: number; failed: number; missing: number };

/**
 * Move the files in `scope` that belong to a hidden message and have not moved yet, up to `limit`, a few at a time.
 * Safe to repeat and to run twice at once. A failure leaves that file for the next run; one the store doesn't have is
 * marked and not tried again. A file moves whatever else its row is attached to, or attaching it there would keep it
 * in place: it is one object, so it is gone from there too.
 *
 * A run starts no more files after `runMs`, which is less than the time between two cron runs.
 */
export async function relocateHiddenFiles(
  scope: HiddenFilesScope = null, limit = BATCH, { fileMs = 30_000, runMs = 240_000 } = {},
): Promise<RelocateResult> {
  const until = Date.now() + runMs;
  const rows = await dueFiles(scope, limit);
  const result: RelocateResult = { moved: 0, failed: 0, missing: 0 };
  for (let i = 0; i < rows.length && Date.now() < until; i += AT_ONCE) {
    const outcomes = await Promise.allSettled(rows.slice(i, i + AT_ONCE).map((r) => relocateFileWithin(r.id, fileMs)));
    for (const o of outcomes) {
      if (o.status === "fulfilled") { result[o.value] += 1; continue; }
      result.failed += 1;
      const err = o.reason as { name?: string; statusCode?: string; code?: string } | undefined;
      logger.debug({ name: err?.name, code: err?.statusCode ?? err?.code }, "moving a hidden chat message's file failed");
    }
  }
  if (result.failed) logger.error("moving hidden chat messages' files failed for some; the next run tries again");
  if (result.missing) logger.error("some hidden chat messages' files are not in storage and may still open elsewhere; see docs/SECURITY.md");
  return result;
}

/** Call after the write that hid the message or conversation has committed. Returns at once and never throws. */
export function relocateHiddenFilesAsync(scope: NonNullable<HiddenFilesScope>): void {
  void (async () => {
    // Batch after batch, until one is not full or settles nothing.
    for (;;) {
      const { moved, failed, missing } = await relocateHiddenFiles(scope);
      if (moved + missing === 0 || moved + missing + failed < BATCH) return;
    }
  })().catch((err: unknown) => {
    logger.error("looking for hidden chat messages' files failed; the next run tries again");
    logger.debug({ name: (err as Error | undefined)?.name }, "looking for hidden chat messages' files failed");
  });
}

/** The keys the original may be at now, likeliest first. Never leaves this file. */
function currentKeys(row: typeof files.$inferSelect, store: StorageProvider): string[] {
  const moved = MOVED_KEY.exec(row.originalPath)?.[0];
  if (row.relocatedAt) return moved ? [moved] : [];
  const original = originalKey(row, store);
  if (!original) return [];
  const old = objectKey(row, original, store);
  const to = (row.relocation as Record<string, string> | null)?.[original]; // a move under way, or one cut short
  return [to, old].filter((k): k is string => !!k);
}

/** The bytes of a stored original, wherever the move has got to; null when the store doesn't have it. The caller has
 *  decided who may read it, and must bound the reading of `body`. Throws when the store fails or doesn't start answering
 *  within `ms`, or when `gone` aborts first. */
export async function openMessageFile(id: string, gone?: AbortSignal, ms = 30_000): Promise<StoredObject | null> {
  const store = getStorage();
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let leave = () => {};
  const expired = new Promise<never>((_, reject) => {
    const giveUp = (why: string) => { reject(new Error(why)); abort.abort(); };
    timer = setTimeout(() => giveUp("storage did not answer in time"), ms);
    leave = () => giveUp("whoever asked for the file has gone");
  });
  expired.catch(() => {});
  if (gone?.aborted) leave(); else gone?.addEventListener("abort", leave);
  try {
    // Twice, because the file may move between reading its row and reading the object.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [row] = await getDb().select().from(files).where(eq(files.id, id));
      if (!row) return null;
      for (const key of currentKeys(row, store)) {
        const asked = untraced(() => store.get(key, abort.signal));
        // An answer that comes after giving up has nobody to read it, and would keep its connection.
        asked.then((late) => { if (abort.signal.aborted) late?.body.cancel().catch(() => {}); }, () => {});
        const found = await Promise.race([asked, expired]);
        if (found) return found;
      }
    }
    return null;
  } finally { clearTimeout(timer); gone?.removeEventListener("abort", leave); }
}
