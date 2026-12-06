-- Dashboard notifications, stored with a read state, and the per-channel follow switch.
-- A notification is one event (an attention reason, a new video on a followed channel);
-- the dashboard lists them newest first and marks them read when clicked.
--
-- Table names are unqualified like the earlier downloader migrations: they land
-- wherever search_path points (`public` in production, a per-run schema in tests).
-- Only the downloader reads and writes `notifications`, so nothing is granted to
-- `localization`.
--
-- Back the database up before applying. One new table and two new profile columns with
-- defaults; nothing existing changes.

BEGIN;

CREATE TABLE notifications (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text        NOT NULL CHECK (kind IN ('attention', 'channel_new_video')),
  -- One event makes one notification; inserts use ON CONFLICT DO NOTHING.
  dedupe_key   text        NOT NULL,
  title        text        NOT NULL,
  body         text        NOT NULL DEFAULT '',
  target_type  text        NOT NULL CHECK (target_type IN ('video', 'channel', 'external')),
  target_ref   text        NOT NULL,
  -- Milliseconds, the precision of a JS Date: the list's (created_at, id) cursor goes
  -- through one, and a microsecond value would make the next page skip rows.
  created_at   timestamptz(3) NOT NULL DEFAULT now(),
  read_at      timestamptz,
  -- Set when the cause went away (an attention reason that cleared).
  resolved_at  timestamptz,
  CONSTRAINT notifications_dedupe_key_key UNIQUE (dedupe_key)
);

-- The list and its (created_at, id) keyset pagination.
CREATE INDEX notifications_recent_idx ON notifications (created_at DESC, id DESC);
-- Unread count and resolve: unread rows only.
CREATE INDEX notifications_unread_idx ON notifications (created_at) WHERE read_at IS NULL;

ALTER TABLE profiles ADD COLUMN followed boolean NOT NULL DEFAULT false;
-- create_time of the newest video the follow poll has seen; NULL means the next poll
-- only records it and notifies nothing.
ALTER TABLE profiles ADD COLUMN follow_watermark timestamptz;

COMMIT;
