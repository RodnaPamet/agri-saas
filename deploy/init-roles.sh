#!/bin/bash
# Docker entrypoint init script for Postgres
# Creates the app_user role required by RLS migrations.
# This runs automatically on first container start (fresh volume).

set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
    DO \$\$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
        CREATE ROLE app_user NOLOGIN;
        RAISE NOTICE 'Created role app_user';
      END IF;
    END
    \$\$;

    GRANT USAGE ON SCHEMA public TO app_user;
    GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO app_user;
    GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO app_user;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_user;
    GRANT app_user TO $POSTGRES_USER;
EOSQL

# ── #4099 — agrent_app, the login role app, worker and pgbouncer use ──
#
# Not a superuser, owns nothing, cannot create roles or databases, and does not
# bypass row-level security. Every RLS policy re-admits a session whose role is
# not `app_user`, so outside a tenant transaction it sees what the owner saw;
# inside one it becomes `app_user` exactly as before. What it can no longer do
# is change the schema, switch the separation rules off, or touch the server.
# docs/runbooks/db-runtime-role.md has the reasoning and the rehearsal.
#
# The password comes from the environment through psql's \getenv, never from
# the command line, where `ps` would show it. Without it the role is still
# created, so the grants exist, but it cannot log in until one is set.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-'EOSQL'
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'agrent_app') THEN
        CREATE ROLE agrent_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
      END IF;
    END
    $$;
    \getenv agrent_app_pw AGRENT_APP_DB_PASSWORD
    \if :{?agrent_app_pw}
      ALTER ROLE agrent_app PASSWORD :'agrent_app_pw';
    \else
      \echo 'AGRENT_APP_DB_PASSWORD is unset: agrent_app has no password and cannot log in yet'
    \endif
    GRANT app_user TO agrent_app;
    GRANT USAGE ON SCHEMA public TO agrent_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agrent_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agrent_app;
    -- Run as the role that applies migrations, so tables created later are covered.
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agrent_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO agrent_app;
    -- dem-tile-sync enables the GeoTIFF reader for one transaction, and PostGIS
    -- lets only a superuser change that setting. Nothing else is granted here:
    -- postgis.enable_outdb_rasters stays superuser-only.
    GRANT SET ON PARAMETER postgis.gdal_enabled_drivers TO agrent_app;
EOSQL

# Not done here: narrowing `_prisma_migrations` to SELECT. That table does not
# exist yet on a fresh volume, because migrations create it after this script,
# and the default privileges above then give agrent_app write access to it.
# docs/runbooks/db-runtime-role.md §4 runs that REVOKE once the table exists.
