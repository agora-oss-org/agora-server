-- A chat message its author deleted keeps its row and its words, for moderation review. Nothing of it may
-- be read over RLS (0017), by its author included; the API answers a blanked message and serves the words
-- only in GET /reports/moderated. RLS can't blank a column, so the whole row is hidden here. Reactions on it
-- go with it: their policy looks the message up under this one. Idempotent.
drop policy if exists "chat_messages_member_read" on "chat_messages";
--> statement-breakpoint
create policy "chat_messages_member_read" on "chat_messages" for select to authenticated
  using (user_deleted_at is null and conversation_id in (select private.current_conversation_ids()));
--> statement-breakpoint

-- The uploader's own file rows carry the address of the file, so those of a deleted message are hidden too.
-- SECURITY DEFINER because a subquery on chat_messages in the policy would see it through the policy above,
-- and could not tell "deleted" from "a chat I have left".
create or replace function private.is_deleted_chat_message(p_message uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.chat_messages m where m.id = p_message and m.user_deleted_at is not null)
$$;
--> statement-breakpoint
revoke all on function private.is_deleted_chat_message(uuid) from public;
--> statement-breakpoint
grant execute on function private.is_deleted_chat_message(uuid) to authenticated;
--> statement-breakpoint
drop policy if exists "files_self_read" on "files";
--> statement-breakpoint
create policy "files_self_read" on "files" for select to authenticated
  using (user_id in (select private.current_profile_ids())
    and (chat_message_id is null or not private.is_deleted_chat_message(chat_message_id)));
--> statement-breakpoint

-- Deleting a message now drops what was derived from its words (lib/chat-messages.ts). The same for those
-- deleted before; `pending_embeddings` holds the text itself.
delete from "content_embeddings" ce where ce.source_type = 'message'
  and not exists (select 1 from "chat_messages" m where m.id = ce.source_id and m.user_deleted_at is null);
--> statement-breakpoint
delete from "pending_embeddings" pe where pe.source_type = 'message'
  and not exists (select 1 from "chat_messages" m where m.id = pe.source_id and m.user_deleted_at is null);
