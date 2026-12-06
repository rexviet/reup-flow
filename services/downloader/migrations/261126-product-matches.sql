-- Product matches: a request to find Douyin videos of one Shopee product, and the
-- ranked candidates the host worker found for it. The downloader creates a request,
-- the host worker claims it over HTTP (`/internal/product-matches/claim`) and posts
-- the result back; a person ticks the right videos and they are queued into the
-- product's own collection (`kind = 'product'`, `external_id` = Shopee item id).
--
-- Table names are unqualified like the earlier downloader migrations: they land
-- wherever search_path points (`public` in production, a per-run schema in tests).
-- Only the downloader reads these tables, so nothing is granted to `localization`.
--
-- Back the database up before applying. Nothing is backfilled; the only change to
-- an existing table is the wider CHECK on `collections.kind`.

BEGIN;

ALTER TABLE collections
  DROP CONSTRAINT collections_kind_check,
  ADD CONSTRAINT collections_kind_check CHECK (kind IN ('channel','mix','manual','product'));

CREATE TABLE product_matches (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Shopee ids, digits only. Text: they are names, not quantities.
  item_id          text        NOT NULL CHECK (item_id ~ '^[0-9]{1,20}$'),
  shop_id          text        CHECK (shop_id ~ '^[0-9]{1,20}$'),
  -- What the worker needs to search with: name, category, price, image_url, link.
  product          jsonb       NOT NULL CHECK (jsonb_typeof(product) = 'object'),
  state            text        NOT NULL DEFAULT 'pending'
                               CHECK (state IN ('pending','running','done','failed')),
  -- The current claim; a result is accepted only with this value.
  claim            uuid,
  lease_expires_at timestamptz,
  -- Counted when claimed, so a worker that dies on a request cannot retry it forever.
  attempts         integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- What the matcher reports beside its candidates.
  queries          jsonb,
  tokens           jsonb,
  crop             jsonb,
  error            text        CHECK (char_length(error) <= 2000),
  -- Set at approval. A deleted collection only forgets the link, never blocks the delete.
  collection_id    uuid        REFERENCES collections (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_matches_claim_check CHECK ((state = 'running') = (claim IS NOT NULL AND lease_expires_at IS NOT NULL))
);

-- The claim scans pending work and expired leases, oldest first.
CREATE INDEX product_matches_open_idx ON product_matches (created_at)
  WHERE state IN ('pending','running');
-- At most one open request per product: a second click finds the first one instead of
-- searching Douyin twice with the same cookie.
CREATE UNIQUE INDEX product_matches_one_open_idx ON product_matches (item_id)
  WHERE state IN ('pending','running');
CREATE INDEX product_matches_item_idx ON product_matches (item_id, created_at DESC);

CREATE TABLE product_match_candidates (
  match_id       uuid        NOT NULL REFERENCES product_matches (id) ON DELETE CASCADE,
  aweme_id       text        NOT NULL CHECK (aweme_id ~ '^[0-9]{1,32}$'),
  -- 1 = best, in the order the matcher ranked them.
  rank           integer     NOT NULL CHECK (rank > 0),
  -- The matcher's `score`: tier weight + image score clamped to [0, 1].
  score          real        NOT NULL,
  -- 2 = the caption names the model, 1 = only the brand, 0 = neither.
  text_tier      smallint    NOT NULL CHECK (text_tier BETWEEN 0 AND 2),
  -- Best cosine between the cover and a product crop; NULL when the cover did not load.
  image_score    real,
  matched_tokens jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(matched_tokens) = 'array'),
  -- Object key of the cover saved at result time, under the claim that saved it; NULL when it
  -- could not be saved.
  cover_key      text,
  "desc"         text        NOT NULL DEFAULT '',
  duration_s     real,
  likes          integer,
  author         text        NOT NULL DEFAULT '',
  query          text        NOT NULL DEFAULT '',
  approved_at    timestamptz,
  PRIMARY KEY (match_id, aweme_id),
  CONSTRAINT product_match_candidates_rank_key UNIQUE (match_id, rank)
);

-- The media link of a cover is looked up by video id.
CREATE INDEX product_match_candidates_aweme_idx ON product_match_candidates (aweme_id)
  WHERE cover_key IS NOT NULL;

COMMIT;
