-- apps/api/drizzle/0067_security_ledger.sql
-- Signal ledger: security events (one row per auth/account event) + hourly activity counters.
-- profile_id deliberately has NO foreign key in either table: rows must survive account deletion.
-- Never stores passwords, tokens, reset codes or request bodies. Idempotent + RLS deny-all (new
-- tables aren't covered by the 0017 guard).
-- Spec: docs/superpowers/specs/2026-12-29-signal-ledger-design.md
SET search_path TO public, extensions;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "security_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "occurred_at" timestamptz NOT NULL DEFAULT now(),
  "event_type" text NOT NULL,
  "outcome" text NOT NULL,
  "profile_id" uuid,
  "ip" inet,
  "user_agent" text,
  "device_id" text,
  "identifier" text,
  "service" text NOT NULL,
  "detail" jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT "security_events_event_type_chk" CHECK ("event_type" IN (
    'signup','signup_rejected','login','logout','oauth_login','external_login','token_refresh',
    'token_reuse_detected','password_change','password_reset_request','password_reset_complete',
    'email_verify','verification_email_request','account_deletion_request','account_deletion_complete'
  )),
  CONSTRAINT "security_events_outcome_chk" CHECK ("outcome" IN ('success','failure')),
  CONSTRAINT "security_events_service_chk" CHECK ("service" IN ('api','secure-chat'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_events_time_idx"
  ON "security_events" ("project_id","occurred_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_events_profile_idx"
  ON "security_events" ("project_id","profile_id","occurred_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_events_ip_idx"
  ON "security_events" ("project_id","ip","occurred_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_events_identifier_idx"
  ON "security_events" ("project_id","identifier","occurred_at" DESC) WHERE "identifier" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "security_activity_hourly" (
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "hour" timestamptz NOT NULL,
  "profile_id" uuid,
  "ip" inet,
  "route_class" text NOT NULL,
  "is_write" boolean NOT NULL,
  "requests" bigint NOT NULL DEFAULT 0,
  "denied" bigint NOT NULL DEFAULT 0,
  "not_found" bigint NOT NULL DEFAULT 0,
  "rate_limited" bigint NOT NULL DEFAULT 0,
  "errors" bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
-- NULLS NOT DISTINCT: anonymous (profile_id null) and unknown-IP counters must still merge on upsert.
CREATE UNIQUE INDEX IF NOT EXISTS "security_activity_hourly_key"
  ON "security_activity_hourly" ("project_id","hour","profile_id","ip","route_class","is_write")
  NULLS NOT DISTINCT;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_activity_hourly_profile_idx"
  ON "security_activity_hourly" ("project_id","profile_id","hour" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_activity_hourly_ip_idx"
  ON "security_activity_hourly" ("project_id","ip","hour" DESC);
--> statement-breakpoint
ALTER TABLE "security_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "deny_all" ON "security_events"; CREATE POLICY "deny_all" ON "security_events" FOR ALL USING (false) WITH CHECK (false);
--> statement-breakpoint
ALTER TABLE "security_activity_hourly" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "deny_all" ON "security_activity_hourly"; CREATE POLICY "deny_all" ON "security_activity_hourly" FOR ALL USING (false) WITH CHECK (false);
