-- A chat message a moderator removed is gone for the members of its chat (the API leaves it out), but RLS
-- still returned it, and its author the addresses of its files. Hidden like a deleted one (0072); its
-- reactions follow. The API's own role bypasses RLS, so moderators still see it there. Idempotent.
drop policy if exists "chat_messages_member_read" on "chat_messages";
--> statement-breakpoint
create policy "chat_messages_member_read" on "chat_messages" for select to authenticated
  using (user_deleted_at is null and moderation_status is distinct from 'removed'
    and conversation_id in (select private.current_conversation_ids()));
--> statement-breakpoint

-- Replaces is_deleted_chat_message (0072), for the reason given there.
create or replace function private.is_hidden_chat_message(p_message uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.chat_messages m
    where m.id = p_message and (m.user_deleted_at is not null or m.moderation_status = 'removed'))
$$;
--> statement-breakpoint
revoke all on function private.is_hidden_chat_message(uuid) from public;
--> statement-breakpoint
grant execute on function private.is_hidden_chat_message(uuid) to authenticated;
--> statement-breakpoint
drop policy if exists "files_self_read" on "files";
--> statement-breakpoint
create policy "files_self_read" on "files" for select to authenticated
  using (user_id in (select private.current_profile_ids())
    and (chat_message_id is null or not private.is_hidden_chat_message(chat_message_id)));
--> statement-breakpoint
drop function if exists private.is_deleted_chat_message(uuid);
