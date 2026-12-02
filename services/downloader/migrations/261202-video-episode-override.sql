-- An episode number set by hand on the dashboard, for a video the automatic numbering gets
-- wrong (a side story, a description with no number). NULL leaves the video to the automatic
-- numbering (Douyin's 合集 episode, the description, then publish order); 0 marks it as not
-- an episode at all, so it takes no number and does not advance the count.

BEGIN;

ALTER TABLE videos
  ADD COLUMN episode_override integer
  CONSTRAINT videos_episode_override_check CHECK (episode_override BETWEEN 0 AND 999);

COMMIT;
