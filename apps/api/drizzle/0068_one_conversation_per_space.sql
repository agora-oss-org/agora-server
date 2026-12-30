-- apps/api/drizzle/0068_one_conversation_per_space.sql
-- One `type = 'space'` conversation per space. The get-or-create was a select followed by an insert
-- with nothing underneath, so two people opening a space's chat first could each create one; and
-- POST /chat/conversations let any account create one for any space. Mirrored in the Drizzle schema
-- (packages/core/src/db/schema/chat.ts).
--
-- The key includes project_id because the old POST never checked that the space belonged to the
-- caller's project: keyed on space_id alone, such a row would block the real project's chat.
--
-- Rows that already break the rule are DETACHED, never deleted. One conversation stays the space's: a
-- conversation whose creator belongs to the space (its owner, or an active member) comes before any
-- other, then the one with the most messages, then the oldest, then the lowest id. The creator comes
-- first because a planter controls both the message count and the age. It is a heuristic (a real
-- creator may have left since), but it only orders duplicates. Each other one gets space_id = NULL and metadata.duplicateSpaceConversation = { spaceId, keptConversationId }. It keeps
-- type 'space', its messages and its members, and that key is enough to undo it or merge it by hand.
-- They are not merged here: a planted conversation can hold people who were never in the space, and
-- merging would show each group's messages to the other.
--
-- The lock keeps a still-running older server from adding a duplicate between the two steps (the
-- migrator runs them in one transaction). Reads are not blocked. Idempotent.
SET search_path TO public, extensions;
--> statement-breakpoint
DO $$
BEGIN
  LOCK TABLE "conversations" IN SHARE ROW EXCLUSIVE MODE;

  WITH ranked AS (
    SELECT c.id, c.space_id,
           first_value(c.id) OVER w AS kept_id
    FROM "conversations" c
    LEFT JOIN LATERAL (
      SELECT count(*) AS n FROM "chat_messages" m WHERE m.conversation_id = c.id
    ) msgs ON true
    WHERE c.type = 'space' AND c.space_id IS NOT NULL
    WINDOW w AS (
      PARTITION BY c.project_id, c.space_id
      ORDER BY (
        EXISTS (SELECT 1 FROM "spaces" s WHERE s.id = c.space_id AND s.user_id = c.created_by_id)
        OR EXISTS (SELECT 1 FROM "space_members" sm
                   WHERE sm.space_id = c.space_id AND sm.user_id = c.created_by_id AND sm.status = 'active')
      ) DESC, msgs.n DESC, c.created_at, c.id
    )
  )
  UPDATE "conversations" c
  SET space_id = NULL,
      metadata = c.metadata || jsonb_build_object('duplicateSpaceConversation',
        jsonb_build_object('spaceId', r.space_id, 'keptConversationId', r.kept_id))
  FROM ranked r
  WHERE c.id = r.id AND r.id <> r.kept_id;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "conversations_space_unique"
  ON "conversations" ("project_id", "space_id") WHERE "type" = 'space';
