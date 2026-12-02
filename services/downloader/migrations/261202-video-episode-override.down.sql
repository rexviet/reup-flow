-- Rollback for 261202-video-episode-override.sql.
--
-- Data loss: every episode number set by hand; those videos go back to the automatic numbering.

BEGIN;

ALTER TABLE videos DROP COLUMN episode_override;

COMMIT;
