-- Rollback for 261203-outfit-node-canvas.sql: back to the list-shaped outfit tables of
-- 261202-outfit-projects.sql.
--
-- Data loss: every outfit project, its nodes, edges and jobs are deleted; a graph has no
-- list form to convert to. The uploaded images and generated media stay in the bucket;
-- remove them by hand if wanted. Back the database up before running this.
--
-- The restored columns come back at the end of their tables (`ADD COLUMN` appends), so
-- column order differs from a fresh 261202 install; names, types, constraints and indexes
-- are the same.

BEGIN;

LOCK TABLE outfit_projects, outfit_nodes, outfit_edges, outfit_jobs IN ACCESS EXCLUSIVE MODE;

DELETE FROM outfit_projects;

DROP INDEX outfit_jobs_one_open_idx;
DROP INDEX outfit_jobs_node_idx;
ALTER TABLE outfit_jobs DROP COLUMN node_id;

DROP TABLE outfit_edges;
DROP TABLE outfit_nodes;

ALTER TABLE outfit_projects
  ADD COLUMN character_key  text NOT NULL,
  ADD COLUMN background_key text,
  ADD COLUMN prompt_start   text NOT NULL,
  ADD COLUMN prompt_swap    text NOT NULL,
  ADD COLUMN prompt_dance   text NOT NULL,
  ADD COLUMN transition     text CHECK (transition IN ('cut','flash')),
  ADD COLUMN final_job_id   uuid;

CREATE TABLE outfit_items (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   uuid        NOT NULL REFERENCES outfit_projects (id) ON DELETE CASCADE,
  position     smallint    NOT NULL CHECK (position >= 0),
  outfit_key   text        NOT NULL,
  image_job_id uuid,
  video_job_id uuid,
  cut_seconds  double precision CHECK (cut_seconds > 0),
  frame_job_id uuid,
  CONSTRAINT outfit_items_position_key UNIQUE (project_id, position),
  CONSTRAINT outfit_items_project_id_key UNIQUE (project_id, id)
);

ALTER TABLE outfit_jobs
  ADD COLUMN item_id uuid,
  ADD CONSTRAINT outfit_jobs_item_check CHECK ((kind = 'concat') = (item_id IS NULL)),
  ADD CONSTRAINT outfit_jobs_item_fkey FOREIGN KEY (project_id, item_id)
    REFERENCES outfit_items (project_id, id) ON DELETE CASCADE;

CREATE UNIQUE INDEX outfit_jobs_one_open_idx ON outfit_jobs (item_id, kind)
  WHERE state IN ('pending','running') AND item_id IS NOT NULL;
CREATE UNIQUE INDEX outfit_jobs_one_open_concat_idx ON outfit_jobs (project_id)
  WHERE state IN ('pending','running') AND kind = 'concat';
CREATE INDEX outfit_jobs_item_idx ON outfit_jobs (item_id, created_at DESC);

COMMIT;
