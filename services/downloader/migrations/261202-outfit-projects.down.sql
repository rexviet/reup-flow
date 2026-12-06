-- Rollback for 261202-outfit-projects.sql.
--
-- Data loss: every outfit project, its outfits and every job (with its history of
-- variants) is dropped. The uploaded images and generated media stay in the bucket;
-- remove them by hand if wanted. Back the database up before running this.

BEGIN;

DROP TABLE outfit_jobs;
DROP TABLE outfit_items;
DROP TABLE outfit_projects;

COMMIT;
