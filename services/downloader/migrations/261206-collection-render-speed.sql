-- The speed a collection's final MP4 plays at, as a whole percentage of the reviewed
-- project (50..300; 150 = 1.5x faster, picture, voice and captions alike). NULL keeps
-- it as reviewed (100). The review worker reads it live when it renders the final
-- video, so a change needs only a new final render.

BEGIN;

ALTER TABLE collections
  ADD COLUMN render_speed_pct smallint CHECK (render_speed_pct BETWEEN 50 AND 300);

COMMIT;
