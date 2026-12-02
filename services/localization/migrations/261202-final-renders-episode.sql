-- The episode of an approved video, as the dashboard numbered it when the video was
-- approved, so the render worker takes the queued videos from the lowest episode up. A
-- video that is not an episode (or one queued before this column) has none and waits
-- behind the numbered ones.

BEGIN;

ALTER TABLE localization.final_renders ADD COLUMN episode integer CHECK (episode > 0);

COMMIT;
