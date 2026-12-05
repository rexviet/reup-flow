-- Outfit projects become graphs for the node canvas on the dashboard's #/outfit tab.
-- A project is a set of nodes (the uploaded images, image and video generations, frame
-- cuts and the final join) wired by edges into named input slots. Every job now belongs
-- to one node; `outfit_items` and the per-project prompts, uploads, transition and final
-- job move onto nodes.
--
-- Table names are unqualified like the earlier downloader migrations: they land
-- wherever search_path points (`public` in production, a per-run schema in tests).
--
-- Data loss: every outfit project, its outfits and its jobs are deleted (test data only).
-- The uploaded images and generated media stay in the bucket; delete the projects through
-- the API before migrating so their files go too. Back the database up before applying.

BEGIN;

-- Locked first and in one order, so a project the running API creates meanwhile cannot
-- slip past the DELETE and survive as a graph project without nodes.
LOCK TABLE outfit_projects, outfit_items, outfit_jobs IN ACCESS EXCLUSIVE MODE;

DELETE FROM outfit_projects;

ALTER TABLE outfit_jobs
  DROP CONSTRAINT outfit_jobs_item_fkey,
  DROP CONSTRAINT outfit_jobs_item_check;
DROP INDEX outfit_jobs_one_open_idx;
DROP INDEX outfit_jobs_one_open_concat_idx;
DROP INDEX outfit_jobs_item_idx;
ALTER TABLE outfit_jobs DROP COLUMN item_id;

DROP TABLE outfit_items;

ALTER TABLE outfit_projects
  DROP COLUMN character_key,
  DROP COLUMN background_key,
  DROP COLUMN prompt_start,
  DROP COLUMN prompt_swap,
  DROP COLUMN prompt_dance,
  DROP COLUMN transition,
  DROP COLUMN final_job_id;

CREATE TABLE outfit_nodes (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid        NOT NULL REFERENCES outfit_projects (id) ON DELETE CASCADE,
  type          text        NOT NULL
                            CHECK (type IN ('character','outfit','background','image','video','frame','concat')),
  -- Canvas position; a drag updates only these two.
  x             double precision NOT NULL,
  y             double precision NOT NULL,
  -- Object key of the uploaded image. Input nodes have one, generating nodes never do.
  upload_key    text,
  -- The node's own prompt, seeded by the API and editable. Jobs freeze theirs in `input`.
  prompt        text,
  -- Where the incoming video is cut, in seconds from its start. A double, so the time a
  -- video player sent reads back bit-equal and the same cut compares equal.
  cut_seconds   double precision,
  -- How the clips are joined; NULL until the user picks one.
  transition    text,
  -- What flows downstream: the chosen variant, or the frame job of the current cut. A
  -- plain uuid without a foreign key, so nodes and jobs do not depend on each other; the
  -- service checks that the job belongs to this node.
  output_job_id uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outfit_nodes_upload_check
    CHECK ((type IN ('character','outfit','background')) = (upload_key IS NOT NULL)),
  CONSTRAINT outfit_nodes_prompt_check
    CHECK (prompt IS NULL OR (type IN ('image','video') AND char_length(prompt) <= 20000)),
  CONSTRAINT outfit_nodes_cut_check
    CHECK (cut_seconds IS NULL OR (type = 'frame' AND cut_seconds > 0)),
  CONSTRAINT outfit_nodes_transition_check
    CHECK (transition IS NULL OR (type = 'concat' AND transition IN ('cut','flash'))),
  CONSTRAINT outfit_nodes_output_check
    CHECK (output_job_id IS NULL OR type IN ('image','video','frame','concat')),
  -- The target of the edges' and jobs' (project_id, node_id) keys, so both ends of an
  -- edge and a job's node are in the same project.
  CONSTRAINT outfit_nodes_project_id_key UNIQUE (project_id, id)
);

CREATE TABLE outfit_edges (
  id         uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid     NOT NULL,
  source_id  uuid     NOT NULL,
  target_id  uuid     NOT NULL,
  -- The target's input slot. Which source types may feed which slot, and how many edges
  -- a slot takes, are checked by the service: a CHECK cannot see the node types.
  slot       text     NOT NULL CHECK (slot IN ('subject','outfit','background','image','video','clip')),
  -- Clip order on a join; 0 on every other slot.
  position   smallint NOT NULL DEFAULT 0,
  -- Only a clip has an order; every other slot stays at 0, so the slot key below holds
  -- one edge per single slot.
  CONSTRAINT outfit_edges_position_check CHECK (position >= 0 AND (slot = 'clip' OR position = 0)),
  CONSTRAINT outfit_edges_self_check CHECK (source_id <> target_id),
  CONSTRAINT outfit_edges_source_fkey FOREIGN KEY (project_id, source_id)
    REFERENCES outfit_nodes (project_id, id) ON DELETE CASCADE,
  CONSTRAINT outfit_edges_target_fkey FOREIGN KEY (project_id, target_id)
    REFERENCES outfit_nodes (project_id, id) ON DELETE CASCADE,
  -- One edge per single slot and a unique clip order. Deferred, so a clip reorder can
  -- swap two positions inside one transaction.
  CONSTRAINT outfit_edges_slot_key UNIQUE (target_id, slot, position) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT outfit_edges_source_target_slot_key UNIQUE (source_id, target_id, slot)
);

-- Every job is the work of one node. The project's existing rows are gone, so the column
-- can be NOT NULL from the start.
ALTER TABLE outfit_jobs
  ADD COLUMN node_id uuid NOT NULL,
  ADD CONSTRAINT outfit_jobs_node_fkey FOREIGN KEY (project_id, node_id)
    REFERENCES outfit_nodes (project_id, id) ON DELETE CASCADE;

-- One open job per node: a second click on Run finds the first job instead of paying
-- the provider twice.
CREATE UNIQUE INDEX outfit_jobs_one_open_idx ON outfit_jobs (node_id)
  WHERE state IN ('pending','running');
-- The variants of one node, newest first.
CREATE INDEX outfit_jobs_node_idx ON outfit_jobs (node_id, created_at DESC);

COMMIT;
