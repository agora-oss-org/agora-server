-- apps/api/drizzle/0069_space_chat_access.sql
-- A space's chat is open to the people in the space, in SQL too. The chat routes and the socket enforce
-- it in lib/conversation-access.ts; semantic search (match_content) and the RLS self-access policies
-- (0017) read conversation_members alone, so a row that outlived the space membership still returned
-- the chat's words. Mirrors lib/conversation-access.ts: change both together.
-- Idempotent: create or replace throughout.
SET search_path TO public, extensions;
--> statement-breakpoint

-- True for any conversation that is not a space's; for a space's, only while the space is live and the
-- person owns it or is an active member. A space conversation with no space_id is open to nobody. This
-- is the space half of the rule only: callers also require an active conversation_members row. Names
-- are qualified because one caller runs with an empty search_path.
CREATE OR REPLACE FUNCTION space_chat_open_to(p_conversation uuid, p_user uuid) returns boolean
language sql stable as $$
  select exists (
    select 1 from public.conversations c
    where c.id = p_conversation
      and (c.type <> 'space' or exists (
        select 1 from public.spaces s
        where s.id = c.space_id and s.project_id = c.project_id and s.deleted_at is null
          and (s.user_id = p_user or exists (
            select 1 from public.space_members sm
            where sm.project_id = s.project_id and sm.space_id = s.id
              and sm.user_id = p_user and sm.status = 'active')))));
$$;
--> statement-breakpoint

create or replace function private.current_conversation_ids()
returns setof uuid language sql stable security definer set search_path = '' as $$
  select cm.conversation_id from public.conversation_members cm
  where cm.is_active and public.space_chat_open_to(cm.conversation_id, cm.user_id) and cm.user_id in (
    select id from public.profiles where auth_user_id = (select auth.uid()))
$$;
--> statement-breakpoint

-- match_content: unchanged from 0066 except the last line of the 'message' branch.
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
        select 1 from chat_messages m where m.id = ce.source_id and m.user_deleted_at is null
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
