-- Rollback for 261126-product-matches.sql.
--
-- Refuses while a product collection exists: its videos would be left in a
-- collection the old CHECK forbids. Move those videos to another collection and
-- delete the product collections first.
--
-- Data loss: every match request and every candidate (with its approval time) is
-- dropped. The cover images under `<S3_KEY_PREFIX>product-covers/` stay in the
-- bucket; remove them by hand if wanted. Back the database up before running this.

BEGIN;

DO $$ BEGIN
  IF EXISTS (SELECT FROM collections WHERE kind = 'product') THEN
    RAISE EXCEPTION 'product collections exist; move their videos and delete them before rolling back';
  END IF;
END $$;

DROP TABLE product_match_candidates;
DROP TABLE product_matches;

ALTER TABLE collections
  DROP CONSTRAINT collections_kind_check,
  ADD CONSTRAINT collections_kind_check CHECK (kind IN ('channel','mix','manual'));

COMMIT;
