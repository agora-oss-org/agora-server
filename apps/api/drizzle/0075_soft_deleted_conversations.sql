-- Deleting a whole chat keeps it, for moderation review, and closes it to everyone: `deleted_at` is set and the
-- row, its messages, reactions, members and files stay (lib/conversation-membership.ts). From then on it behaves
-- as a conversation that does not exist. This is the database's half: the API's is lib/conversation-access.ts,
-- and the two change together. No route clears `deleted_at`. Idempotent.
SET search_path TO public, extensions;
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
--> statement-breakpoint

-- One LIVE chat per space (0068): a deleted one makes room for the next. Mirrored in the Drizzle schema.
DROP INDEX IF EXISTS "conversations_space_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_space_unique"
  ON "conversations" ("project_id", "space_id") WHERE "type" = 'space' AND "deleted_at" IS NULL;
--> statement-breakpoint

-- As in 0069, plus the first condition, which holds for every type of conversation. Through
-- private.current_conversation_ids() it decides the RLS reads of conversations, conversation_members,
-- chat_messages and, by way of their messages, chat_message_reactions.
CREATE OR REPLACE FUNCTION space_chat_open_to(p_conversation uuid, p_user uuid) returns boolean
language sql stable as $$
  select exists (
    select 1 from public.conversations c
    where c.id = p_conversation and c.deleted_at is null
      and (c.type <> 'space' or exists (
        select 1 from public.spaces s
        where s.id = c.space_id and s.project_id = c.project_id and s.deleted_at is null
          and (s.user_id = p_user or exists (
            select 1 from public.space_members sm
            where sm.project_id = s.project_id and sm.space_id = s.id
              and sm.user_id = p_user and sm.status = 'active')))));
$$;
--> statement-breakpoint

-- The uploader's own file rows, as for a deleted or removed message (0074).
create or replace function private.is_hidden_chat_message(p_message uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.chat_messages m
    join public.conversations c on c.id = m.conversation_id
    where m.id = p_message
      and (m.user_deleted_at is not null or m.moderation_status = 'removed' or c.deleted_at is not null))
$$;
--> statement-breakpoint

-- match_content: unchanged from 0069 except the first two lines of the 'message' branch. Not left to
-- space_chat_open_to, which a project admin's search skips.
CREATE OR REPLACE FUNCTION match_content(
  p_project uuid, p_embedding vector(1024), p_limit int default 20,
  p_source_types text[] default null, p_space uuid default null,
  p_viewer uuid default null, p_privileged boolean default false, p_hide_removed boolean default false,
  p_space_ids uuid[] default null
) returns table (source_type text, source_id uuid, similarity double precision)
language sql stable as $$
  select ce.source_type, ce.source_id, 1 - (ce.embedding <=> p_embedding) as similarity
  from content_embeddings ce
  where ce.project_id = p_project
    and (p_source_types is null or ce.source_type = any(p_source_types))
    and case ce.source_type
      when 'entity' then exists (
        select 1 from entities e where e.id = ce.source_id and e.deleted_at is null
          and (p_space is null or e.space_id = p_space)
          and (p_space_ids is null or e.space_id = any(p_space_ids))
          and (not p_hide_removed or e.moderation_status is distinct from 'removed')
          and (p_privileged or space_readable(e.space_id, p_viewer)))
      when 'comment' then exists (
        select 1 from comments c join entities e on e.id = c.entity_id
          where c.id = ce.source_id and c.deleted_at is null
          and (p_space is null or e.space_id = p_space)
          and (p_space_ids is null or e.space_id = any(p_space_ids))
          and (not p_hide_removed or c.moderation_status is distinct from 'removed')
          and (p_privileged or space_readable(e.space_id, p_viewer)))
      when 'message' then p_space is null and p_space_ids is null and exists (
        select 1 from chat_messages m join conversations c on c.id = m.conversation_id
          where m.id = ce.source_id and m.user_deleted_at is null and c.deleted_at is null
          and (not p_hide_removed or m.moderation_status is distinct from 'removed')
          and (p_privileged or exists (
            select 1 from conversation_members cm
            where cm.conversation_id = m.conversation_id and cm.user_id = p_viewer and cm.is_active
              and space_chat_open_to(cm.conversation_id, cm.user_id))))
      -- Events honour space scoping like entities (an event may carry a space_id); the whole
      -- visibility decision delegates to the shared gate.
      when 'event' then exists (
        select 1 from events e where e.id = ce.source_id
          and (p_space is null or e.space_id = p_space)
          and (p_space_ids is null or e.space_id = any(p_space_ids))
          and can_view_event(ce.source_id, p_viewer, p_privileged, p_hide_removed))
      else false
    end
  order by ce.embedding <=> p_embedding
  limit p_limit;
$$;
