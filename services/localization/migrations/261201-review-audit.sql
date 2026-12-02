-- What the host worker's check of a freshly dubbed project found: the notes a reviewer
-- reads before watching (lines it fixed, places to listen to again), the revision it
-- checked, and the lines whose voice file only outlasts its caption by silence, which the
-- mismatch count then leaves out. One check per generation; the scan never writes these.

BEGIN;

ALTER TABLE localization.review_status
  ADD COLUMN audit_notes      jsonb,
  ADD COLUMN audited_revision text,
  ADD COLUMN audit_cleared    integer[] NOT NULL DEFAULT '{}',
  ADD COLUMN audited_at       timestamptz;

COMMIT;
