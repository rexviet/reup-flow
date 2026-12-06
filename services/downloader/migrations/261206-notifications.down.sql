-- Rollback for 261206-notifications.sql.
--
-- Data loss: every notification, and which channels are followed with their poll
-- watermarks. Back the database up before running this.

BEGIN;

ALTER TABLE profiles DROP COLUMN follow_watermark;
ALTER TABLE profiles DROP COLUMN followed;

DROP TABLE notifications;

COMMIT;
