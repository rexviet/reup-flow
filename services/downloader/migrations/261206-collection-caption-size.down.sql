-- Rollback for 261206-collection-caption-size.sql. Data loss: every collection's caption
-- size setting. Back the database up before running this.

BEGIN;

ALTER TABLE collections DROP COLUMN caption_size_pct;

COMMIT;
