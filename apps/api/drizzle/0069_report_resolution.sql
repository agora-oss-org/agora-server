-- How a report was resolved, and the moderator's note: the SDK's moderated-reports list filters on
-- pending / dismissed / actioned and shows `actionTaken`. Reports resolved before this stay null, which
-- the API reads as actioned (nothing recorded which it was). Idempotent.
ALTER TABLE "reports" ADD COLUMN IF NOT EXISTS "resolution" text;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN IF NOT EXISTS "action_taken" text;
