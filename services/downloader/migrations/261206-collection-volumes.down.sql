-- Rollback for 261206-collection-volumes.sql. Restores `bgm_offset_db` from the music
-- volume (the same gain in dB, rounded to 0.5 dB and held within -24..24) and drops both
-- volume columns. Data loss: every collection's original voice volume, and the music
-- volume's precision below 0.5 dB. Back the database up before running this.

BEGIN;

ALTER TABLE collections
  ADD COLUMN bgm_offset_db real CHECK (bgm_offset_db BETWEEN -24 AND 24
                                       AND bgm_offset_db * 2 = trunc(bgm_offset_db * 2));

UPDATE collections
   SET bgm_offset_db = LEAST(24, GREATEST(-24, round(2 * 20 * log(bgm_volume_pct / 100.0)) / 2))
 WHERE bgm_volume_pct IS NOT NULL;

ALTER TABLE collections DROP COLUMN bgm_volume_pct, DROP COLUMN original_voice_pct;

COMMIT;
