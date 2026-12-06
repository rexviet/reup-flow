#!/usr/bin/env bash
# Real Postgres; touches only databases created here. No live truncate/drop.
set -euo pipefail
cd "$(dirname "$0")/../.."
name="reup_migration_test_$(date +%s)_$$"
psql_() { docker compose exec -T postgres sh -c 'db=$1; shift; psql -X -U "$POSTGRES_USER" -d "$db" -v ON_ERROR_STOP=1 -qAt "$@"' sh "$name" "$@"; }
cleanup() { docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" --if-exists "$1"' sh "$name"; }
trap cleanup EXIT
docker compose exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" "$1"' sh "$name"
run() { MIGRATION_TEST_DATABASE="$name" bash scripts/apply-migrations.sh; }
assert_sql() { local got; got=$(printf '%s\n' "$1" | psql_); [ "$got" = "$2" ] || { echo "assertion failed: expected $2 got $got" >&2; exit 1; }; }
run
assert_sql 'SELECT count(*) FROM public.applied_migrations' 26
run
assert_sql 'SELECT count(*) FROM public.applied_migrations' 26

# Dashboard migrations: outbox accepts 'held' only, and a down/up round trip works.
printf "INSERT INTO public.profiles(sec_user_id) VALUES ('p'); INSERT INTO public.collections(kind,external_id,sec_user_id,name) VALUES ('channel','p','p','p'); INSERT INTO public.videos(aweme_id,sec_user_id,create_time,collection_id) SELECT a,'p',now(),c.id FROM unnest(ARRAY['h0','h1','h2']) a, public.collections c;\n" | psql_
printf "INSERT INTO localization.glossary(collection_id,term_zh,term_vi,source_aweme_id,workflow_id) SELECT id,'苹果','Apple','h0','w' FROM public.collections;\n" | psql_
# The first held row starts the sequential queue and leaves 'pending'; the second stays held.
printf "INSERT INTO public.localization_outbox(aweme_id,state) VALUES ('h0','held'),('h1','held');\n" | psql_
if printf "INSERT INTO public.localization_outbox(aweme_id,state) VALUES ('h2','bogus');\n" | psql_ 2>/dev/null; then
  echo 'bogus outbox state unexpectedly accepted' >&2; exit 1
fi
if psql_ -1 < services/downloader/migrations/261112-dashboard-intake.down.sql 2>/dev/null; then
  echo 'down unexpectedly passed with held rows' >&2; exit 1
fi
printf "DELETE FROM public.localization_outbox;\n" | psql_
psql_ -1 < services/downloader/migrations/261206-notifications.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261206-collection-render-speed.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261206-collection-volumes.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261206-collection-caption-size.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261203-outfit-node-canvas.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261202-outfit-projects.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261126-product-matches.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261115-collection-watermark-uploads.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261115-collection-watermarks.down.sql >/dev/null 2>&1
psql_ -1 < services/localization/migrations/261115-final-renders-state-idx.down.sql >/dev/null 2>&1
psql_ -1 < services/localization/migrations/261115-outbox-bypass-skips-grant.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261115-outbox-bypass-skips.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261114-collection-cover-geometry.down.sql >/dev/null 2>&1
psql_ -1 < services/localization/migrations/261114-glossary-collection-scope.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261114-collections.down.sql >/dev/null 2>&1
psql_ -1 < services/localization/migrations/261114-auto-queue-switch.down.sql >/dev/null 2>&1
psql_ -1 < services/localization/migrations/261113-sequential-queue.down.sql >/dev/null 2>&1
psql_ -1 < services/localization/migrations/261112-review-delivery.down.sql >/dev/null 2>&1
psql_ -1 < services/downloader/migrations/261112-dashboard-intake.down.sql >/dev/null 2>&1
assert_sql "SELECT count(*) FROM pg_tables WHERE (schemaname,tablename) IN (('public','review_decisions'),('localization','final_renders'),('public','auto_queue_inflight'),('public','collections'),('public','folder_exports'),('public','auto_queue_settings'),('public','collection_watermarks'),('public','product_matches'),('public','outfit_projects'),('public','outfit_items'),('public','outfit_jobs'),('public','outfit_nodes'),('public','outfit_edges'),('public','notifications'))" 0
assert_sql "SELECT channel_id || ':' || term_vi FROM localization.glossary" 'p:Apple'
printf "DELETE FROM public.applied_migrations WHERE name IN ('261112-dashboard-intake.sql','261112-review-delivery.sql','261113-sequential-queue.sql','261114-auto-queue-switch.sql','261114-collections.sql','261114-glossary-collection-scope.sql','261114-collection-cover-geometry.sql','261115-outbox-bypass-skips.sql','261115-outbox-bypass-skips-grant.sql','261115-final-renders-state-idx.sql','261115-collection-watermarks.sql','261115-collection-watermark-uploads.sql','261126-product-matches.sql','261202-outfit-projects.sql','261203-outfit-node-canvas.sql','261206-collection-caption-size.sql','261206-collection-volumes.sql','261206-collection-render-speed.sql','261206-notifications.sql');\n" | psql_
run
assert_sql 'SELECT count(*) FROM public.applied_migrations' 26
# The re-applied backfill gives the existing videos their channel collection again.
assert_sql "SELECT count(*) FROM public.videos v JOIN public.collections c ON c.id = v.collection_id WHERE c.kind = 'channel' AND c.external_id = 'p'" 3
assert_sql "SELECT c.external_id || ':' || g.term_vi FROM localization.glossary g JOIN public.collections c ON c.id = g.collection_id" 'p:Apple'

# The worker role (NOSUPERUSER) writes what it owns, reads decisions, and nothing more.
printf "INSERT INTO public.studio_open_requests(aweme_id,generation) VALUES ('h1',1); INSERT INTO public.review_decisions(aweme_id,generation,decision,approved_revision) VALUES ('h1',1,'approved','rev1');\n" | psql_
cat <<'SQL' | psql_
SET ROLE localization;
INSERT INTO localization.final_renders(aweme_id,generation,approved_revision) VALUES ('h1',1,'rev1');
UPDATE localization.final_renders SET state='rendering', attempts=attempts+1, claim=gen_random_uuid(), lease_expires_at=now()+interval '5 min' WHERE state='queued';
UPDATE localization.final_renders SET state='rendered', final_key='k.mp4', srt_key='k.srt', rendered_at=now() WHERE aweme_id='h1';
INSERT INTO localization.review_status(aweme_id,generation,revision,cue_count,mismatch_count,dirty) VALUES ('h1',1,'rev1',3,0,false)
  ON CONFLICT (aweme_id,generation) DO UPDATE SET revision=EXCLUDED.revision, checked_at=now();
INSERT INTO localization.host_workers(name,info) VALUES ('host','{}') ON CONFLICT (name) DO UPDATE SET seen_at=now(), info=EXCLUDED.info;
UPDATE public.studio_open_requests SET state='done', error=NULL, handled_at=now() WHERE state='pending';
SQL
assert_sql "SET ROLE localization; SELECT decision FROM public.review_decisions WHERE aweme_id='h1'" approved
# Moving an approval onto a new revision is the one change the worker makes to a decision.
assert_sql "SET ROLE localization; UPDATE public.review_decisions SET approved_revision='rev2' WHERE aweme_id='h1' AND approved_revision='rev1' RETURNING approved_revision" rev2
assert_sql "SET ROLE localization; SELECT count(*) FROM public.collection_watermarks" 0
for denied in \
  "INSERT INTO public.review_decisions(aweme_id,generation,decision) VALUES ('h1',2,'approved')" \
  "UPDATE public.review_decisions SET decision='returned'" \
  "DELETE FROM public.review_decisions" \
  "INSERT INTO public.collection_watermarks(collection_id,image_key,image_sha256,frame_width,frame_height,aweme_id,time_ms,x,y,w,h) SELECT id,'k','0000000000000000000000000000000000000000000000000000000000000000',10,10,'h1',0,0,0,8,8 FROM public.collections" \
  "DELETE FROM public.collection_watermarks" \
  "UPDATE public.studio_open_requests SET aweme_id='x'" \
  "INSERT INTO public.studio_open_requests(aweme_id,generation) VALUES ('h1',3)" \
  "SELECT * FROM public.publications"; do
  if err=$(printf 'SET ROLE localization; %s;\n' "$denied" | psql_ 2>&1); then
    echo "worker role unexpectedly allowed: $denied" >&2; exit 1
  fi
  case "$err" in *'permission denied for table'*) ;; *) echo "not a privilege error for: $denied: $err" >&2; exit 1 ;; esac
done
printf "TRUNCATE public.review_decisions, public.studio_open_requests, localization.final_renders, localization.review_status, localization.host_workers, public.videos, public.profiles CASCADE;\n" | psql_
printf '%s\n' "INSERT INTO localization.runs(aweme_id,generation,workflow_id,status,review_key) VALUES ('7001',1,'old','needs_human','review/old.mp4');" | psql_
backup="backups/migration-fixture-$$.dump"
(umask 077; docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$1" -Fc' sh "$name" > "$backup")
shasum -a 256 "$backup" > "$backup.sha256"
cat services/localization/migrations/261108-review-project-key.down.sql | psql_
printf 'DROP TABLE public.applied_migrations;\n' | psql_
run
assert_sql "SELECT status || ':' || review_key || ':' || (project_key IS NULL) FROM localization.runs" 'needs_human:review/old.mp4:true'
cat services/localization/migrations/261108-review-project-key.down.sql | psql_
cat <<'SQL' | psql_
DELETE FROM public.applied_migrations WHERE name = '261108-review-project-key.sql';
CREATE FUNCTION public.reject_ledger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF NEW.name = '261108-review-project-key.sql' THEN
    PERFORM pg_terminate_backend(pg_backend_pid());
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reject_ledger BEFORE INSERT ON public.applied_migrations FOR EACH ROW EXECUTE FUNCTION public.reject_ledger();
SQL
if run; then echo 'injected crash unexpectedly passed' >&2; exit 1; fi
assert_sql "SELECT count(*) FROM information_schema.columns WHERE table_schema='localization' AND table_name='runs' AND column_name='project_key'" 0
assert_sql "SELECT count(*) FROM public.applied_migrations WHERE name='261108-review-project-key.sql'" 0
printf 'DROP TRIGGER reject_ledger ON public.applied_migrations; DROP FUNCTION public.reject_ledger();\n' | psql_
run
printf "DROP TABLE public.applied_migrations; ALTER TABLE public.jobs DROP COLUMN error;\n" | psql_
if run; then echo 'partial baseline unexpectedly passed' >&2; exit 1; fi
docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d "$1" --clean --if-exists --exit-on-error' sh "$name" < "$backup"
assert_sql "SELECT status || ':' || review_key FROM localization.runs" 'needs_human:review/old.mp4'
run
echo 'PASS: fresh, existing ledger, ledger-less upgrade, second run, DDL/ledger failure atomicity, unknown schema rejection, down and restore'
