-- Outfit projects: the dance outfit-change tool on the dashboard's #/outfit tab.
-- A project is one character image, its outfits in order and an optional background.
-- Every image edit, image-to-video generation, frame extraction and final join is a
-- row in `outfit_jobs`, kept as history so older variants stay visible. The downloader
-- creates jobs; the host worker claims them over HTTP and posts the output back, like
-- `product_matches`.
--
-- Table names are unqualified like the earlier downloader migrations: they land
-- wherever search_path points (`public` in production, a per-run schema in tests).
-- Only the downloader reads these tables, so nothing is granted to `localization`.
--
-- Back the database up before applying. New tables only; nothing existing changes.

BEGIN;

CREATE TABLE outfit_projects (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  -- Object keys of the uploaded images. No background means the plain studio prompts.
  character_key  text        NOT NULL,
  background_key text,
  -- The project's own copy of the prompts, seeded by the API from the plain or the
  -- background set at creation and editable afterwards. Jobs freeze theirs in `input`.
  prompt_start   text        NOT NULL,
  prompt_swap    text        NOT NULL,
  prompt_dance   text        NOT NULL,
  -- Provider ids, from the environment at creation.
  image_provider text        NOT NULL,
  video_provider text        NOT NULL,
  video_seconds  smallint    NOT NULL DEFAULT 8 CHECK (video_seconds > 0),
  video_size     text        NOT NULL DEFAULT '720x1280' CHECK (video_size ~ '^[0-9]{1,5}x[0-9]{1,5}$'),
  -- How the trimmed clips are joined; NULL until the user picks one.
  transition     text        CHECK (transition IN ('cut','flash')),
  -- The accepted concat job. No foreign key: jobs reference projects, not the other way.
  final_job_id   uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outfit_items (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id   uuid        NOT NULL REFERENCES outfit_projects (id) ON DELETE CASCADE,
  -- 0-based order of the outfit in the video.
  position     smallint    NOT NULL CHECK (position >= 0),
  outfit_key   text        NOT NULL,
  -- The accepted variants and the frame job of the current cut. Plain uuids without
  -- foreign keys, so the two tables do not depend on each other; the service checks
  -- that a job belongs to this item.
  image_job_id uuid,
  video_job_id uuid,
  -- Where the accepted video is cut, in seconds from its start. A double, so the time a
  -- video player sent reads back bit-equal and the same cut compares equal.
  cut_seconds  double precision CHECK (cut_seconds > 0),
  frame_job_id uuid,
  CONSTRAINT outfit_items_position_key UNIQUE (project_id, position),
  -- The target of the jobs' (project_id, item_id) key, so a job's outfit is in its project.
  CONSTRAINT outfit_items_project_id_key UNIQUE (project_id, id)
);

CREATE TABLE outfit_jobs (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid        NOT NULL REFERENCES outfit_projects (id) ON DELETE CASCADE,
  -- Every kind but the final join works on one outfit of this project.
  item_id          uuid,
  kind             text        NOT NULL CHECK (kind IN ('image','video','frame','concat')),
  -- Image and video jobs name the provider that generates them; ffmpeg jobs have none.
  provider         text,
  -- Prompt, ordered input object keys and parameters (cut seconds, transition, clip
  -- list), frozen at enqueue time so a later prompt edit does not change this job.
  input            jsonb       NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  state            text        NOT NULL DEFAULT 'pending'
                               CHECK (state IN ('pending','running','done','failed','cancelled')),
  -- The current claim; an output is accepted only with this value.
  claim            uuid,
  lease_expires_at timestamptz,
  -- Counted when claimed, so a worker that dies on a job cannot retry it forever.
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- The provider's task id of a video job, stored by the worker right after submit. A
  -- job claimed again after its worker died resumes this paid task instead of submitting
  -- (and paying for) a new one. Kept after the job ends, as history.
  provider_task_id text,
  output_key       text,
  -- mime, width, height, duration, fps of the output.
  output_meta      jsonb       CHECK (jsonb_typeof(output_meta) = 'object'),
  error            text        CHECK (char_length(error) <= 2000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outfit_jobs_item_check CHECK ((kind = 'concat') = (item_id IS NULL)),
  CONSTRAINT outfit_jobs_provider_check CHECK ((kind IN ('image','video')) = (provider IS NOT NULL)),
  CONSTRAINT outfit_jobs_claim_check CHECK ((state = 'running') = (claim IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CONSTRAINT outfit_jobs_output_check CHECK (state <> 'done' OR output_key IS NOT NULL),
  -- Only a video generation is an async provider task; the id goes into a URL path.
  CONSTRAINT outfit_jobs_provider_task_check CHECK (
    provider_task_id IS NULL OR (kind = 'video' AND provider_task_id ~ '^[A-Za-z0-9._:-]{1,200}$')),
  -- MATCH SIMPLE: a concat job (no item) is not checked against outfit_items.
  CONSTRAINT outfit_jobs_item_fkey FOREIGN KEY (project_id, item_id)
    REFERENCES outfit_items (project_id, id) ON DELETE CASCADE
);

-- The claim scans pending work and expired leases, oldest first.
CREATE INDEX outfit_jobs_open_idx ON outfit_jobs (created_at)
  WHERE state IN ('pending','running');
-- One open job per outfit and kind, and one open join per project: a second click on
-- Regenerate finds the first job instead of paying the provider twice.
CREATE UNIQUE INDEX outfit_jobs_one_open_idx ON outfit_jobs (item_id, kind)
  WHERE state IN ('pending','running') AND item_id IS NOT NULL;
CREATE UNIQUE INDEX outfit_jobs_one_open_concat_idx ON outfit_jobs (project_id)
  WHERE state IN ('pending','running') AND kind = 'concat';
-- The variants of one outfit, newest first.
CREATE INDEX outfit_jobs_item_idx ON outfit_jobs (item_id, created_at DESC);
-- The jobs of a project, newest first: the concat variants have no item.
CREATE INDEX outfit_jobs_project_idx ON outfit_jobs (project_id, created_at DESC);

COMMIT;
