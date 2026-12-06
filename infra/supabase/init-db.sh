#!/bin/sh
# Idempotent. Prepares a Supabase project for the lite stack; run by `scripts/lite.sh init`
# inside the `postgres` client container of docker-compose.lite.yml (libpq variables point
# at the Supabase session pooler as the project's `postgres` user).
#
# - The app gets its own database (POSTGRES_DB, default `reup`): Supabase's Data API serves
#   only the `postgres` database, and pg_dump of a separate database holds only our schema,
#   so the migration runner's backup and restore check work without Supabase internals.
# - `localization` is a login role, as in infra/postgres/create-databases.sh. `postgres`
#   on Supabase is not a superuser, so it is made a member of the role: migrations transfer
#   table ownership to it.
# - anon and authenticated (the Data API roles) get nothing in the app database.
set -eu

: "${POSTGRES_USER:?}" "${POSTGRES_DB:?}" "${SUPABASE_LOCALIZATION_DB_PASSWORD:?}"

psql_() { psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "$@"; }

psql_ -d postgres -v db="$POSTGRES_DB" -v pw="$SUPABASE_LOCALIZATION_DB_PASSWORD" <<'SQL'
SELECT format('CREATE DATABASE %I', :'db')
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec
SELECT 'CREATE ROLE localization LOGIN'
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'localization') \gexec
SELECT format('ALTER ROLE localization LOGIN NOCREATEDB NOCREATEROLE PASSWORD %L', :'pw') \gexec
-- Since PostgreSQL 16 the creator of a role is a member WITH ADMIN only, without SET, so
-- MEMBER is already true here; migrations need SET (ALTER ... OWNER TO localization).
SELECT format('GRANT localization TO %I WITH INHERIT TRUE, SET TRUE', current_user)
 WHERE NOT pg_has_role(current_user, 'localization', 'SET') \gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO localization', :'db') \gexec
SQL

psql_ -d "$POSTGRES_DB" <<'SQL'
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
    END IF;
  END LOOP;
END $$;
SQL

echo "supabase init-db: ok ($POSTGRES_DB)"
