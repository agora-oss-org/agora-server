// Hard-delete media cleanup (CONTENT_DELETE_MODE=hard). A hard content delete removes DB rows via FK
// cascades, but no cascade can reach MinIO/Supabase Storage — so the delete handlers collect the files
// rows FIRST (collectFileRows), hard-delete the parent row, then remove the objects asynchronously
// (removeMediaAsync, best-effort). Soft mode never calls into this module: tombstoned content is
// conceptually recoverable, so its media must survive. Nor does deleting a chat message, soft in either mode:
// its files move to a new address instead (lib/chat-files.ts).
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { comments, files } from "../db/schema/index.js";
import { getStorage } from "./storage/index.js";
import { logger } from "./logger.js";

/** The slice of a files row the cleanup needs (works for both Drizzle rows and tests). */
export interface FileRowLike {
  projectId: string;
  originalPath: string;
  image: unknown;
  /** A move under way, old key -> new key: the object may be at either (lib/chat-files.ts). */
  relocation?: unknown;
}

/** 256 random bits in a fixed folder: where the file of a hidden chat message moves (lib/chat-files.ts). */
export const MOVED_KEY = /withheld\/[0-9a-f]{64}$/;

/** The keys of an image row's variants, as they were recorded. */
export function variantKeys(row: Pick<FileRowLike, "image">): string[] {
  const variants = (row.image as { variants?: Record<string, { path?: unknown }> } | null)?.variants;
  if (!variants || typeof variants !== "object") return [];
  return Object.values(variants).flatMap((v) => (v && typeof v.path === "string" && v.path ? [v.path] : []));
}

export type FileAssoc =
  | { entityId: string } // the entity's own files + its comments' files (comments cascade with it)
  | { commentId: string } // the comment's files + its reply subtree's files (parent_id cascade)
  | { eventId: string };

/**
 * Derive the storage object keys for one files row. Variants carry bare keys
 * (`image.variants.*.path`); `original_path` stores the full PUBLIC URL, so the key is the substring
 * from the `${projectId}/` marker on — every upload key is built with that prefix, and this stays
 * correct even if S3_PUBLIC_URL changed since upload. The original of a hidden chat message's file has no
 * marker once it has moved, so its new key is recognised by its form. Any other original without one is skipped.
 */
export function fileObjectKeys(row: FileRowLike): string[] {
  const keys = new Set<string>();
  const marker = `${row.projectId}/`;
  const idx = row.originalPath.indexOf(marker);
  const moved = MOVED_KEY.exec(row.originalPath)?.[0];
  if (moved) keys.add(moved);
  else if (idx >= 0) keys.add(row.originalPath.slice(idx));
  for (const key of variantKeys(row)) keys.add(key);
  for (const key of Object.values((row.relocation ?? {}) as Record<string, string>)) keys.add(key);
  return [...keys];
}

/**
 * Load the files rows a hard delete of `assoc` will cascade away. MUST be awaited BEFORE the parent
 * row delete — afterwards the rows (and with them the object keys) are gone.
 */
export async function collectFileRows(projectId: string, assoc: FileAssoc): Promise<FileRowLike[]> {
  if ("entityId" in assoc) {
    return getDb()
      .select()
      .from(files)
      .where(
        and(
          eq(files.projectId, projectId),
          or(
            eq(files.entityId, assoc.entityId),
            inArray(
              files.commentId,
              getDb().select({ id: comments.id }).from(comments).where(eq(comments.entityId, assoc.entityId)),
            ),
          ),
        ),
      );
  }
  if ("commentId" in assoc) {
    // The parent_id FK cascades the whole reply subtree with the root comment — collect all of it.
    const subtree = await getDb().execute<{ id: string }>(sql`
      with recursive sub as (
        select id from comments where id = ${assoc.commentId}::uuid and project_id = ${projectId}::uuid
        union all
        select c.id from comments c join sub on c.parent_id = sub.id
      )
      select id from sub
    `);
    const ids = subtree.map((r) => r.id);
    if (!ids.length) return [];
    return getDb()
      .select()
      .from(files)
      .where(and(eq(files.projectId, projectId), inArray(files.commentId, ids)));
  }
  return getDb()
    .select()
    .from(files)
    .where(and(eq(files.projectId, projectId), eq(files.eventId, assoc.eventId)));
}

/** Remove the storage objects for `rows`. Never throws — failure logs and is accepted. */
export async function removeMedia(rows: FileRowLike[], context: string): Promise<void> {
  const keys = [...new Set(rows.flatMap(fileObjectKeys))];
  if (!keys.length) return;
  try {
    await getStorage().remove(keys);
    logger.debug({ context, count: keys.length }, "storage: hard-delete media removed");
  } catch (err) {
    logger.error("storage: hard-delete media removal failed");
    // Not the keys, nor the error, which can name them: one may be where a hidden message's file moved.
    logger.debug({ name: (err as Error | undefined)?.name, context, count: keys.length }, "storage: hard-delete media removal failed");
  }
}

/** Fire-and-forget wrapper for delete handlers (mirrors indexEntityAsync). */
export function removeMediaAsync(rows: FileRowLike[], context: string): void {
  void removeMedia(rows, context);
}
