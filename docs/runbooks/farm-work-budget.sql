-- P10.10 farm-work budget — a ONE-OFF report (owner ruling 2026-12-22).
--
-- Did farm work drop after the P10 launch? The budget is a 5% drop in journal
-- entries or tasks created. There is NO guard and NO automatic rollback:
-- this file is read by a person, once, 30 days after launch, and the verdict
-- goes to the owner. See docs/runbooks/farm-work-budget.md.
--
-- COUNTS ONLY. No query selects a title, a body, a name or a user column.
--
-- READ-ONLY: everything runs inside a READ ONLY transaction that is rolled
-- back.
--
-- WHO RUNS IT: the database owner role inside the `agrent-db` container.
-- `LogEntry`, `Task` and `UsageEvent` are tenant-scoped under RLS, so through
-- the application role with no tenant bound every count would read ZERO and
-- the report would show a 100% drop for the wrong reason. Check 0.1 is the
-- positive control: it must print `true`.
--
-- WINDOWS: `launch` is a UTC timestamp — the moment `LAUNCH_OPENED` was
-- appended to the `launch` chain. BEFORE is [launch − 30 days, launch),
-- AFTER is [launch, launch + 30 days). Run it between launch + 30 days and
-- launch + 60 days: earlier, a short AFTER window reads as a drop; later,
-- `UsageEvent` rows from the BEFORE window (deleted after 90 days) are gone
-- and section 3 reads as a rise.
--
--   sudo docker exec -i agrent-db sh -c 'psql -v ON_ERROR_STOP=1 \
--     -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
--     -v launch="2027-01-15 09:00:00"' \
--     < docs/runbooks/farm-work-budget.sql
--
-- Each result set is (section, item, value).

\set ON_ERROR_STOP on
BEGIN READ ONLY;

-- ── 0. Controls ───────────────────────────────────────────────────────────────
-- 0.1 The role sees past RLS. If `false`, stop.
SELECT '0.1' AS section, 'rls_bypassed' AS item,
       (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)::text AS value;

-- 0.2 The AFTER window is complete. If `false`, stop: it is too early.
SELECT '0.2' AS section, 'after_window_complete' AS item,
       (now() AT TIME ZONE 'UTC' >= (:'launch'::timestamp + interval '30 days'))::text AS value;

-- 0.2b The BEFORE window's UsageEvent rows still exist. They are deleted after
-- 90 days, so past launch + 60 days section 3 loses its baseline. If `false`,
-- read sections 2 and 4 only.
SELECT '0.2b' AS section, 'usage_events_before_window_retained' AS item,
       (now() AT TIME ZONE 'UTC' < (:'launch'::timestamp + interval '60 days'))::text AS value;

-- 0.3 Denominators, so an empty table is not read as "no work".
SELECT '0.3' AS section, 'log_entry_rows_all_time' AS item, count(*)::text AS value FROM "LogEntry"
UNION ALL
SELECT '0.3', 'task_rows_all_time', count(*)::text FROM "Task"
UNION ALL
SELECT '0.3', 'usage_event_rows_all_time', count(*)::text FROM "UsageEvent";

-- ── 1. The cohort ─────────────────────────────────────────────────────────────
-- SAME-FARM comparison: farms that already existed when the BEFORE window
-- opened. New farms arriving after launch would otherwise inflate AFTER and
-- hide a drop among the farms that were already working.
-- A farm soft-deleted AFTER launch stays in the cohort: dropping it would
-- remove its BEFORE work too and hide exactly the loss the budget measures.
-- `cohort_farms_deleted_since_launch` says how many such farms there are.
-- Inlined into every query below rather than a temp table: a READ ONLY
-- transaction refuses every CREATE, temporary ones included.
SELECT '1' AS section, 'cohort_farms_deleted_since_launch' AS item, count(*)::text AS value FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND "deletedAt" >= :'launch'::timestamp;
SELECT '1' AS section, 'cohort_farms' AS item, count(*)::text AS value FROM (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp)) cohort;

-- ── 2. Rows created, per window ───────────────────────────────────────────────
-- Journal entries as the JOURNAL counts them: what a person wrote, so not the
-- task flow's lines that are not recorded in the diary (the LogEntryFilters
-- rule). Sample data is excluded. Creation is counted whether or not the row
-- was deleted later — the question is whether work was RECORDED.
WITH w AS (
    SELECT (:'launch'::timestamp - interval '30 days') AS b0,
           :'launch'::timestamp AS b1,
           (:'launch'::timestamp + interval '30 days') AS b2
)
SELECT '2' AS section, 'journal_entries_before' AS item, count(*)::text AS value
FROM "LogEntry" e, w
WHERE e."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
  AND e."isSampleData" = false
  AND NOT (e."operationParcelId" IS NOT NULL AND e."recordedInDiary" = false)
  AND e."createdAt" >= w.b0 AND e."createdAt" < w.b1
UNION ALL
SELECT '2', 'journal_entries_after', count(*)::text
FROM "LogEntry" e, w
WHERE e."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
  AND e."isSampleData" = false
  AND NOT (e."operationParcelId" IS NOT NULL AND e."recordedInDiary" = false)
  AND e."createdAt" >= w.b1 AND e."createdAt" < w.b2
UNION ALL
SELECT '2', 'farm_tasks_before', count(*)::text
FROM "Task" t, w
WHERE t."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
  AND t."type" IN ('FARM_TASK', 'FIELD_OPERATION')
  AND t."createdAt" >= w.b0 AND t."createdAt" < w.b1
UNION ALL
SELECT '2', 'farm_tasks_after', count(*)::text
FROM "Task" t, w
WHERE t."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
  AND t."type" IN ('FARM_TASK', 'FIELD_OPERATION')
  AND t."createdAt" >= w.b1 AND t."createdAt" < w.b2;

-- ── 3. Usage events, per window ───────────────────────────────────────────────
-- The client-side view of the same work. A row count that held while these
-- fell would mean the work moved somewhere the events do not see; the
-- reverse would mean telemetry stopped, not the farmers.
WITH w AS (
    SELECT (:'launch'::timestamp - interval '30 days') AS b0,
           :'launch'::timestamp AS b1,
           (:'launch'::timestamp + interval '30 days') AS b2
)
SELECT '3' AS section,
       u."name" || CASE WHEN u."at" < w.b1 THEN '_before' ELSE '_after' END AS item,
       count(*)::text AS value
FROM "UsageEvent" u, w
WHERE u."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
  AND u."name" IN ('treatment_saved', 'activity_saved', 'task_created', 'task_closed')
  AND u."at" >= w.b0 AND u."at" < w.b2
GROUP BY u."name", (u."at" < w.b1)
ORDER BY 2;

-- ── 4. Verdict ────────────────────────────────────────────────────────────────
-- `within_budget` is true when AFTER is at least 95% of BEFORE. A BEFORE of
-- zero has no ratio and prints `no_baseline` rather than a pass.
WITH w AS (
    SELECT (:'launch'::timestamp - interval '30 days') AS b0,
           :'launch'::timestamp AS b1,
           (:'launch'::timestamp + interval '30 days') AS b2
), c AS (
    SELECT
        (SELECT count(*) FROM "LogEntry" e, w WHERE e."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
            AND e."isSampleData" = false
            AND NOT (e."operationParcelId" IS NOT NULL AND e."recordedInDiary" = false)
            AND e."createdAt" >= w.b0 AND e."createdAt" < w.b1) AS jb,
        (SELECT count(*) FROM "LogEntry" e, w WHERE e."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
            AND e."isSampleData" = false
            AND NOT (e."operationParcelId" IS NOT NULL AND e."recordedInDiary" = false)
            AND e."createdAt" >= w.b1 AND e."createdAt" < w.b2) AS ja,
        (SELECT count(*) FROM "Task" t, w WHERE t."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
            AND t."type" IN ('FARM_TASK', 'FIELD_OPERATION')
            AND t."createdAt" >= w.b0 AND t."createdAt" < w.b1) AS tb,
        (SELECT count(*) FROM "Task" t, w WHERE t."tenantId" IN (SELECT id FROM "Tenant" WHERE "createdAt" < (:'launch'::timestamp - interval '30 days') AND ("deletedAt" IS NULL OR "deletedAt" >= :'launch'::timestamp))
            AND t."type" IN ('FARM_TASK', 'FIELD_OPERATION')
            AND t."createdAt" >= w.b1 AND t."createdAt" < w.b2) AS ta
)
SELECT '4' AS section, 'journal_within_budget' AS item,
       CASE WHEN jb = 0 THEN 'no_baseline' ELSE (ja >= 0.95 * jb)::text END AS value FROM c
UNION ALL
SELECT '4', 'tasks_within_budget',
       CASE WHEN tb = 0 THEN 'no_baseline' ELSE (ta >= 0.95 * tb)::text END FROM c;

ROLLBACK;
