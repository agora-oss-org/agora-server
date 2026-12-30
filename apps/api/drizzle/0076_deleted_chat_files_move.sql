-- The stored files of a deleted or removed chat message, or of a deleted chat, move to an address nobody was ever
-- given (apps/api/src/lib/chat-files.ts). `relocation` is the move under way, old key -> new key, written before the
-- store is touched so a second attempt finishes the same move; `relocated_at` says it is done. The index is the list
-- of what may still have to move, longest untouched first. Mirrored in the Drizzle schema. Idempotent.
SET search_path TO public, extensions;
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN IF NOT EXISTS "relocation" jsonb;
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN IF NOT EXISTS "relocated_at" timestamp with time zone;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "files_chat_unmoved_idx" ON "files" ("updated_at")
  WHERE "chat_message_id" IS NOT NULL AND "relocated_at" IS NULL;
