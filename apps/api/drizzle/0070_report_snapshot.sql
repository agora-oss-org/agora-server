-- What was reported, and by whom it was written, kept on the report itself. Both used to be read from the
-- live chat message, so an author could edit the words away before a moderator looked, and once the
-- message row was gone nothing said the report was about them. Set for chat messages only. Idempotent.
ALTER TABLE "reports" ADD COLUMN IF NOT EXISTS "target_user_id" uuid REFERENCES "profiles"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN IF NOT EXISTS "snapshot_content" text;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN IF NOT EXISTS "snapshot_gif" jsonb;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN IF NOT EXISTS "snapshot_at" timestamp with time zone;--> statement-breakpoint

-- Reports filed before this get the message as it is now, dated now: earlier edits can't be known.
UPDATE "reports" r SET "target_user_id" = m."user_id", "snapshot_content" = m."content", "snapshot_gif" = m."gif", "snapshot_at" = now()
FROM "chat_messages" m
WHERE r."target_type" = 'message' AND r."snapshot_at" IS NULL AND m."id" = r."target_id" AND m."project_id" = r."project_id";--> statement-breakpoint

-- A reporter may read their own report's row over RLS (0017). Not these columns: the snapshot is for those
-- handling the report, and so are the author link and the moderator's note (0069). A column added later
-- is not readable there until it is granted.
REVOKE SELECT ON "reports" FROM anon, authenticated;--> statement-breakpoint
GRANT SELECT ("id", "project_id", "reporter_id", "target_type", "target_id", "space_id", "reason", "details", "resolved_at", "resolved_by_id", "created_at") ON "reports" TO authenticated;
