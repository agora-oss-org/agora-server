-- Follows 0076 (apps/api/src/lib/chat-files.ts). `relocation_missing_at` says that a hidden chat message's file was
-- found at neither its old key nor its new one: the row keeps its old address, and nothing tries again until the
-- column is cleared. The indexes let the search start from what is hidden (deleted and removed messages, deleted chats
-- and spaces) instead of from every file ever sent in a chat. Mirrored in the Drizzle schema. Idempotent.
SET search_path TO public, extensions;
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN IF NOT EXISTS "relocation_missing_at" timestamp with time zone;
--> statement-breakpoint
DROP INDEX IF EXISTS "files_chat_unmoved_idx";
--> statement-breakpoint
CREATE INDEX "files_chat_unmoved_idx" ON "files" ("chat_message_id")
  WHERE "chat_message_id" IS NOT NULL AND "relocated_at" IS NULL AND "relocation_missing_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_messages_hidden_idx" ON "chat_messages" ("id")
  WHERE "user_deleted_at" IS NOT NULL OR "moderation_status" = 'removed';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversations_deleted_idx" ON "conversations" ("id") WHERE "deleted_at" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "spaces_deleted_idx" ON "spaces" ("id") WHERE "deleted_at" IS NOT NULL;
--> statement-breakpoint

-- As in 0075, plus the chat of a deleted space, whose files move now too: their uploader must not read the new address
-- from the row. The API's twin is isHiddenMessage() (lib/moderation-visibility.ts).
create or replace function private.is_hidden_chat_message(p_message uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.chat_messages m
    join public.conversations c on c.id = m.conversation_id
    where m.id = p_message
      and (m.user_deleted_at is not null or m.moderation_status = 'removed' or c.deleted_at is not null
        or (c.type = 'space' and exists (select 1 from public.spaces s where s.id = c.space_id and s.deleted_at is not null))))
$$;
