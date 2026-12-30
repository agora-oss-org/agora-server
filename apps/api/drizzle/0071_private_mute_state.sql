-- Who muted a conversation is private to them. Members of a conversation may read its roster over RLS (0017),
-- and RLS cannot hide a column, so a member could read everyone's mute state there. The API answers the
-- person's own (POST …/mute and `currentMember`). A column added later is not readable over RLS until it is
-- granted. Idempotent.
REVOKE SELECT ON "conversation_members" FROM anon, authenticated;--> statement-breakpoint
GRANT SELECT ("id", "project_id", "conversation_id", "user_id", "role", "last_read_at", "is_active", "left_at", "created_at", "updated_at") ON "conversation_members" TO authenticated;
