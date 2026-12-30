-- Ninth reaction type: `hug`. Reputation +2 and ranking weight 2, both the same as `love`.
-- The migrator runs every pending migration in ONE transaction, and Postgres refuses to use an enum value in the
-- transaction that added it. So nothing here may turn 'hug' into a reaction_type: reaction_reputation compares
-- text (a SQL-language body is parsed when it is created), and the other functions only read jsonb keys.
-- Existing rows keep their reaction_counts without a "hug" key; every reader treats a missing key as 0.
-- Idempotent.
SET search_path TO public, extensions;
--> statement-breakpoint
ALTER TYPE "public"."reaction_type" ADD VALUE IF NOT EXISTS 'hug';
--> statement-breakpoint
ALTER TABLE "entities" ALTER COLUMN "reaction_counts" SET DEFAULT '{"upvote":0,"downvote":0,"like":0,"love":0,"wow":0,"sad":0,"angry":0,"funny":0,"hug":0}'::jsonb;
--> statement-breakpoint
ALTER TABLE "comments" ALTER COLUMN "reaction_counts" SET DEFAULT '{"upvote":0,"downvote":0,"like":0,"love":0,"wow":0,"sad":0,"angry":0,"funny":0,"hug":0}'::jsonb;
--> statement-breakpoint
-- As 0002, plus hug. Keep the ::text cast (see above).
create or replace function reaction_reputation(rt reaction_type) returns int
language sql immutable as $$
  select case rt::text
    when 'upvote' then 1 when 'downvote' then -1 when 'like' then 1 when 'love' then 2
    when 'wow' then 1 when 'funny' then 1 when 'hug' then 2 else 0 end $$;
--> statement-breakpoint
-- As 0003, plus hug.
create or replace function hot_score(rc jsonb, created timestamptz) returns double precision
language sql immutable as $$
  select
    let.sign * log(greatest(abs(let.net), 1)) + (extract(epoch from created) - 1700000000) / 45000.0
  from (
    select
      ( coalesce((rc->>'upvote')::int,0) + coalesce((rc->>'like')::int,0)
        + coalesce((rc->>'love')::int,0)*2 + coalesce((rc->>'wow')::int,0)
        + coalesce((rc->>'funny')::int,0) + coalesce((rc->>'hug')::int,0)*2
        - coalesce((rc->>'downvote')::int,0) ) as net,
      case when ( coalesce((rc->>'upvote')::int,0) - coalesce((rc->>'downvote')::int,0) ) >= 0
           then 1 else -1 end as sign
  ) let
$$;
--> statement-breakpoint
-- As 0014, plus hug. The weight comes from the caller (default 2: DEFAULT_WEIGHTS in lib/ranking.ts).
CREATE OR REPLACE FUNCTION recompute_decay_scores(p_project uuid, p_half_life_hours double precision, p_weights jsonb)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  WITH calc AS (
    SELECT e.id,
      ( coalesce((p_weights->>'upvote')::float8, 0) * coalesce((e.reaction_counts->>'upvote')::int, 0)
      + coalesce((p_weights->>'like')::float8, 0)   * coalesce((e.reaction_counts->>'like')::int, 0)
      + coalesce((p_weights->>'love')::float8, 0)   * coalesce((e.reaction_counts->>'love')::int, 0)
      + coalesce((p_weights->>'wow')::float8, 0)    * coalesce((e.reaction_counts->>'wow')::int, 0)
      + coalesce((p_weights->>'funny')::float8, 0)  * coalesce((e.reaction_counts->>'funny')::int, 0)
      + coalesce((p_weights->>'sad')::float8, 0)    * coalesce((e.reaction_counts->>'sad')::int, 0)
      + coalesce((p_weights->>'angry')::float8, 0)  * coalesce((e.reaction_counts->>'angry')::int, 0)
      + coalesce((p_weights->>'hug')::float8, 0)    * coalesce((e.reaction_counts->>'hug')::int, 0)
      - coalesce((p_weights->>'downvote')::float8, 0) * coalesce((e.reaction_counts->>'downvote')::int, 0)
      ) AS net,
      greatest(extract(epoch FROM (now() - e.created_at)) / 3600.0, 0) AS age_h
    FROM entities e
    WHERE e.deleted_at IS NULL AND (p_project IS NULL OR e.project_id = p_project)
  )
  UPDATE entities e SET
    score = sign(calc.net) * log(greatest(abs(calc.net), 1)) - 0.6931471805599453 * calc.age_h / greatest(p_half_life_hours, 0.1),
    score_updated_at = now()
  FROM calc WHERE e.id = calc.id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;
