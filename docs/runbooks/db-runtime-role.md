# Runbook — a runtime database role that is not the superuser

**Status: DESIGN, not applied and not rehearsed.** No compose, script or
migration change exists for it yet. Rehearse the whole of §3 before scheduling
§4, and do not combine it with another structural change.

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
   ```

2. **Run the integration suite with the application's client on `agrent_app`**
   and fixtures still on the owner. Assert first that `SELECT rolsuper FROM
   pg_roles WHERE rolname = session_user` is false on the application's
   connection. Without that, a green run may have used the old role.
3. Run the browser suite against a production build the same way, and start the
   worker long enough for each schedule to fire once.
4. Restore a production dump **with its globals** and repeat the query in §2:
   roles travel in the globals file, not in the dump.

A failure in 2 or 3 is a finding about that call site. Fix it there; do not
widen the role.

## 4. The change, once rehearsed

One pull request, holding:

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
the role can log in **through a scratch client on `db:5432`**, then
`deploy/apply.sh`. The image that unsets the variable must already be running.

Verify: `/api/readyz` is ready; `session_user` from the app's own connection is
`agrent_app`; one write made in the app appears with its audit row; and a full
hour of worker logs holds no `permission denied`.

## 5. Rollback

The old compose file and `.env` are backed up by the steps above, and
`deploy/apply.sh` prints its rollback command. No data and no schema changes, so
going back is a recreate of three containers. Leave the role in place: unused,
it holds nothing open.
