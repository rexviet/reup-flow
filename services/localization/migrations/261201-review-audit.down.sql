-- Rollback for 261201-review-audit.sql.

BEGIN;

ALTER TABLE localization.review_status
  DROP COLUMN audit_notes,
  DROP COLUMN audited_revision,
  DROP COLUMN audit_cleared,
  DROP COLUMN audited_at;

COMMIT;
