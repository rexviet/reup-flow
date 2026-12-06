-- Rollback for 261206-collection-render-speed.sql. Data loss: every collection's render
-- speed setting. Back the database up before running this.

BEGIN;

ALTER TABLE collections DROP COLUMN render_speed_pct;

COMMIT;
