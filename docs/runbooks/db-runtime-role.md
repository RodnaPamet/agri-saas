# Runbook — a runtime database role that is not the superuser

**Status: applied on the VM on 2027-01-01 (18:22 UTC, #4099).** The app, the
worker and pgbouncer connect as `agrent_app`; an hour later their logs held no
permission or authentication error and `/api/readyz` was ready. §3 records the
rehearsal; its step 4 needs a production dump and is still open. §4 lists what
the change holds and the order on the VM. Do not combine it with another
structural change.

**Do not run `deploy/apply.sh` from a checkout holding this change until §4's
steps on the VM are done.** Compose refuses to start without
`AGRENT_APP_DB_PASSWORD`, which is the intended stop, and the role must exist
with that password before app, worker and pgbouncer are recreated.

## 1. What is true today, and what this changes

`app` and `worker` log in to Postgres as `POSTGRES_USER`, the cluster's
superuser. Tenant isolation holds inside the context helpers in
`src/lib/db-context.ts`, which `SET LOCAL ROLE app_user` for the transaction.
But the session underneath stays a superuser, so row-level security is a rule
the application follows rather than a limit on what its connection can do.

Afterwards the runtime logs in as **`agrent_app`**, which owns nothing and
cannot change the schema, other roles or the server. Migrations keep the owner.

| | today | after |
|---|---|---|
| `DATABASE_URL` (through pgbouncer) | superuser | `agrent_app` |
| `DIRECT_DATABASE_URL`, for `prisma migrate` only | superuser | superuser, and absent from the serving process |
| tenant transactions | `SET LOCAL ROLE app_user` | the same |

## 2. Why it should work without touching a policy

Read from a fully migrated database on 2026-12-21. Re-measure on the day:

- 145 of 197 tables have row-level security, all with `FORCE`. **Every one has
  a policy admitting any session whose role is not `app_user`**, so
  `agrent_app` outside a tenant transaction sees what the superuser sees now.
- All 411 policies apply to `PUBLIC`. None names a login role.
- No function in `public` is `SECURITY DEFINER`. The two trigger functions that
  read the role compare it with `app_user` only.

```sql
-- Must return no rows: a protected table agrent_app could not read.
SELECT relname FROM pg_class r
WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relrowsecurity
  AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = r.oid
                  AND pg_get_expr(p.polqual, p.polrelid) LIKE '%role%app_user%');
```

The query above asks whether a table has any such policy. The rehearsal also
asked it per command (SELECT, INSERT, UPDATE, DELETE) and found no gap. One
policy is RESTRICTIVE and so applies to every role:
`exchange_thread_insert_names_self`. The application opens threads only inside
a tenant transaction, which satisfies it.

**What can still break**, because a superuser is never refused and this role is:
disabling a trigger, `session_replication_role`, DDL or `TRUNCATE` outside a
migration, server-wide statistics views, and a table created later by a role
whose default privileges do not cover `agrent_app`. A read of `src/` found no
use of the first four. One operator command outside it sets
`session_replication_role`, on the owner connection
(`docs/runbooks/audit-log-cleanup.md`). A read is not a run, which is what §3
is for.

## 3. Rehearsal, on a disposable database

1. Create the role. It takes its password from a file, never the command line:

   ```sql
   CREATE ROLE agrent_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
   GRANT app_user TO agrent_app;
   GRANT USAGE ON SCHEMA public TO agrent_app;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agrent_app;
   GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agrent_app;
   -- As the role that runs migrations, or later tables are not covered.
   ALTER DEFAULT PRIVILEGES IN SCHEMA public
     GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agrent_app;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public
     GRANT USAGE, SELECT ON SEQUENCES TO agrent_app;
   REVOKE ALL ON TABLE "_prisma_migrations" FROM agrent_app;
   GRANT SELECT ON TABLE "_prisma_migrations" TO agrent_app;
   -- dem-tile-sync turns the GeoTIFF reader on for one transaction, and
   -- PostGIS lets only a superuser change that setting. As a superuser.
   GRANT SET ON PARAMETER postgis.gdal_enabled_drivers TO agrent_app;
   ```

   The last line covers that one setting. `postgis.enable_outdb_rasters`, which
   would let a raster point at a file or an address, stays superuser-only.

2. **Run the integration suite with the application's client on `agrent_app`**
   and fixtures still on the owner. Assert first that `SELECT rolsuper FROM
   pg_roles WHERE rolname = session_user` is false on the application's
   connection. Without that, a green run may have used the old role.
3. Run the browser suite against a production build the same way, and start the
   worker long enough for each schedule to fire once.
4. Restore a production dump **with its globals** and repeat the query in §2:
   roles travel in the globals file, not in the dump.

A failure in 2 or 3 is a finding about that call site. Fix it there; do not
widen the role. The setting above is the one exception, because the call site
cannot do its work without it.

### Result, 2026-12-24

| Step | Result |
|---|---|
| Role check | `rolsuper` and `rolbypassrls` are false on the application's connection, a tenant transaction runs as `app_user`, and `CREATE TABLE` is refused |
| 2. Database tests | 3,730 of 3,741 pass. The other 11, and the clean-up of four suites, are fixtures that use the application's client for owner work: `TRUNCATE`, `session_replication_role`, and an exchange thread inserted outside a tenant transaction |
| 3. Worker | All 53 schedules fired once, beside a control run on the owner. One difference: `dem-tile-sync` failed until the setting above was granted, then loaded its tile |
| 3. Browser tests | 223 of 226 pass and 2 are skipped. The one failure, a font width check, fails the same way on the owner in that environment. No permission or RLS error in either server log |
| 4. Production dump | Not done. The query in §2 was run on production itself on 2026-12-24 and returned no rows |

No test runs the loader of `dem-tile-sync`: the slope suite builds its own
raster. Only firing the schedule could find this.

## 4. The change, once rehearsed

Landed in #4099. Decided there, where this list left it open:

- pgbouncer has **no `ADMIN_USERS`** any more. Its image writes one user, now
  the application's, and the admin console can pause and shut the pooler down;
  nothing in this repository uses it. `STATS_USERS: agrent_app` keeps the
  read-only `SHOW POOLS` / `SHOW STATS`. The healthcheck names `agrent_app`;
  `pg_isready` does not authenticate, so the name is only a label.
- `deploy/init-roles.sh` creates the role on a FRESH volume, password through
  psql's `\getenv`. It does not narrow `_prisma_migrations`, which does not
  exist yet at that point; the REVOKE below does, on any volume.
- `scripts/machine-listener.ts` is not deployed in the compose file, so it was
  not changed.

On the VM, once, before the apply (an existing volume never runs the init
script). As the owner, on `db:5432`, with the password typed into a `\password`
prompt rather than a command:

```sql
-- the same block as deploy/init-roles.sh, then:
\password agrent_app
REVOKE ALL ON TABLE "_prisma_migrations" FROM agrent_app;
GRANT SELECT ON TABLE "_prisma_migrations" TO agrent_app;
```

`agrent_app` is a member of `app_user`, and production's `app_user` held
INSERT, UPDATE and DELETE on `_prisma_migrations`, so the two lines above did
not stop the runtime role writing that table. On 2027-01-01 the VM also ran:

```sql
REVOKE INSERT, UPDATE, DELETE ON TABLE "_prisma_migrations" FROM app_user;
```

after which `has_table_privilege('agrent_app', '_prisma_migrations', 'INSERT')`
is false. Run the same line on any database restored from a dump taken before
that date.

Then add `AGRENT_APP_DB_PASSWORD` to `/opt/agrent/.env` (backed up first) with
the same value.

The change holds:

- a guarded, repeatable role and grant block for a fresh volume
  (`deploy/init-roles.sh`). An existing volume never runs that file, so
  production gets the same block by hand, once, before the apply;
- `DATABASE_URL` for `app` and `worker` on `agrent_app`, with a new required
  password key in `deploy/env.prod.example`;
- **pgbouncer**: its image writes one user from `DB_USER` / `DB_PASSWORD`, so
  those two become `agrent_app`. `ADMIN_USERS` and the healthcheck name the old
  user and have to be decided explicitly;
- `scripts/entrypoint.sh`: unset `DIRECT_DATABASE_URL` after `prisma migrate
  deploy` and before the server starts. The worker needs the same after
  `scripts/wait-for-migrations.sh`, which uses it. Nothing under `src/` reads it
  beyond its declaration in `src/env.ts`; check `scripts/machine-listener.ts` if
  that listener is deployed by then;
- `POSTGRES_PASSWORD: ""` in both services' `environment:`. `env_file` passes it
  to them today, and changing the URL alone would leave it there;
- the role table in `docs/rls-tenant-isolation.md`, and a test that the runtime
  URL never names the owner.

Order on the VM: create the role, back up `.env` and add the password, confirm
the role can log in **through a scratch client on `db:5432`** and that
`SET LOCAL postgis.gdal_enabled_drivers = 'GTiff'` is accepted there, then
`deploy/apply.sh`. The image that unsets the variable must already be running.

Verify: `/api/readyz` is ready; `session_user` from the app's own connection is
`agrent_app`; one write made in the app appears with its audit row; and a full
hour of worker logs holds no `permission denied`.

## 5. Rollback

The old compose file and `.env` are backed up by the steps above, and
`deploy/apply.sh` prints its rollback command. No data and no schema changes, so
going back is a recreate of three containers. Leave the role in place: unused,
it holds nothing open.
