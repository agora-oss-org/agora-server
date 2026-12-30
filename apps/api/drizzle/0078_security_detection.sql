-- Security detection: flags raised by rules over the signal ledger (0067), the checker's per-project run
-- row (with its lease) and the alert deliveries. Flags hold IPs and emails, so they follow the ledger's
-- posture. `rule` and `source` carry no CHECK: a new rule must not need a migration. Idempotent + RLS
-- deny-all (new tables aren't covered by the 0017 guard).
-- Operator note: these tables must be owned by the role the API connects as. If you apply migrations as
-- another role (e.g. a superuser), ALTER TABLE ... OWNER TO it afterwards, or the deny-all RLS and the
-- missing grants lock the API out.
-- Spec: docs/superpowers/specs/2026-12-30-security-detection-design.md
SET search_path TO public, extensions;
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "security_config" jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "security_flags" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "source" text NOT NULL DEFAULT 'ledger',
  "rule" text NOT NULL,
  "severity" text NOT NULL,
  "status" text NOT NULL DEFAULT 'open',
  "subject_type" text NOT NULL,
  "subject_value" text NOT NULL,
  "count" integer NOT NULL,
  "peak_count" integer NOT NULL,
  "evidence" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "first_seen_at" timestamptz NOT NULL DEFAULT now(),
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "alert_severity" text,
  "dismissed_by_id" uuid REFERENCES "profiles"("id") ON DELETE SET NULL,
  "dismissed_at" timestamptz,
  "suppress_until" timestamptz,
  "note" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "security_flags_severity_chk" CHECK ("severity" IN ('low','medium','high')),
  CONSTRAINT "security_flags_alert_severity_chk" CHECK ("alert_severity" IN ('low','medium','high')),
  CONSTRAINT "security_flags_status_chk" CHECK ("status" IN ('open','dismissed','expired')),
  CONSTRAINT "security_flags_subject_type_chk" CHECK ("subject_type" IN ('ip','ip_range','profile','email','email_domain')),
  CONSTRAINT "security_flags_note_len" CHECK (char_length("note") <= 2000)
);
--> statement-breakpoint
-- One open flag per problem; dismissed and expired ones stay beside it.
CREATE UNIQUE INDEX IF NOT EXISTS "security_flags_open_subject_key"
  ON "security_flags" ("project_id","rule","subject_type","subject_value") WHERE "status" = 'open';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_flags_listing_idx"
  ON "security_flags" ("project_id","status","last_seen_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_flags_last_seen_idx"
  ON "security_flags" ("project_id","last_seen_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "security_detector_runs" (
  "project_id" uuid PRIMARY KEY NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "lease_owner" text,
  "lease_expires_at" timestamptz,
  "last_started_at" timestamptz,
  "last_finished_at" timestamptz,
  "last_error" text,
  "rules_run" integer NOT NULL DEFAULT 0,
  "rules_failed" integer NOT NULL DEFAULT 0,
  "rows_capped" integer NOT NULL DEFAULT 0,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "security_alert_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "rule" text NOT NULL,
  "severity" text NOT NULL,
  "format" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "flag_count" integer NOT NULL,
  "flag_ids" uuid[] NOT NULL DEFAULT '{}',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "sent_at" timestamptz,
  CONSTRAINT "security_alert_deliveries_severity_chk" CHECK ("severity" IN ('low','medium','high')),
  CONSTRAINT "security_alert_deliveries_format_chk" CHECK ("format" IN ('generic','slack','ntfy')),
  CONSTRAINT "security_alert_deliveries_status_chk" CHECK ("status" IN ('pending','sent','failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_alert_deliveries_rule_idx"
  ON "security_alert_deliveries" ("project_id","rule","created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "security_alert_deliveries_status_idx"
  ON "security_alert_deliveries" ("project_id","status");
--> statement-breakpoint
ALTER TABLE "security_flags" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "deny_all" ON "security_flags"; CREATE POLICY "deny_all" ON "security_flags" FOR ALL USING (false) WITH CHECK (false);
--> statement-breakpoint
ALTER TABLE "security_detector_runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "deny_all" ON "security_detector_runs"; CREATE POLICY "deny_all" ON "security_detector_runs" FOR ALL USING (false) WITH CHECK (false);
--> statement-breakpoint
ALTER TABLE "security_alert_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "deny_all" ON "security_alert_deliveries"; CREATE POLICY "deny_all" ON "security_alert_deliveries" FOR ALL USING (false) WITH CHECK (false);
