-- A collection's two mix volumes, as whole percentages. `bgm_volume_pct` (10..200) is
-- the music's level against where the automatic balance puts it; NULL keeps 100. It
-- replaces `bgm_offset_db`: each stored offset becomes the percentage of the same gain,
-- round(100 * 10^(dB/20)) held within 10..200, and the dB column goes. The localization
-- worker turns the percentage back into dB when it mixes. `original_voice_pct` (0..100)
-- is the original voice's loudness under the dub as a percentage of the dub's; NULL
-- keeps the worker's default. Sung spans keep the original voice at full level anyway.

BEGIN;

ALTER TABLE collections
  ADD COLUMN bgm_volume_pct     smallint CHECK (bgm_volume_pct BETWEEN 10 AND 200),
  ADD COLUMN original_voice_pct smallint CHECK (original_voice_pct BETWEEN 0 AND 100);

UPDATE collections
   SET bgm_volume_pct = LEAST(200, GREATEST(10, round(100 * power(10, bgm_offset_db / 20.0))))
 WHERE bgm_offset_db IS NOT NULL;

ALTER TABLE collections DROP COLUMN bgm_offset_db;

COMMIT;
