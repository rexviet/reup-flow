-- The caption font size a collection asks for, as a whole percentage of the frame
-- height (1..10). NULL keeps the size derived from the frame height, as before. The
-- localization worker reads it with the cover geometry, at dispatch and when a cover
-- relayout makes a new review revision.

BEGIN;

ALTER TABLE collections
  ADD COLUMN caption_size_pct smallint CHECK (caption_size_pct BETWEEN 1 AND 10);

COMMIT;
