-- DSA transparency counts — fills docs/compliance/dsa-transparency-report-template.md
--
-- DRAFT for the owner and their lawyer (OD10). Not legal advice.
--
-- COUNTS ONLY. No query here selects a body, a detail, a rationale, an id or a
-- person column. A change that adds one turns this from a statistics query into
-- a disclosure and must not be made.
--
-- READ-ONLY: the whole file runs inside a READ ONLY transaction that is rolled
-- back, so a typo cannot write.
--
-- WHO RUNS IT: the database owner role inside the `agrent-db` container.
-- `ModerationAction` and `StatementOfReasons` deny `app_user` outright under
-- RLS, so through the application role every count would silently read ZERO —
-- the "closed door and empty queue look identical" shape. Check 0.1 below is the
-- positive control for that: it must print `rls_bypassed = t`.
--
-- PERIOD: two UTC timestamps. Prisma stores `DateTime` as `timestamp(3)`
-- without time zone, in UTC. For a calendar half-year in Sofia time, convert
-- the boundaries first (e.g. 2027-01-01 00:00 Europe/Sofia = 2026-12-31 22:00
-- UTC).
--
-- Run on the VM (values never leave psql's stdout):
--
--   sudo docker exec -i agrent-db sh -c 'psql -v ON_ERROR_STOP=1 \
--     -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
--     -v period_start="2026-06-30 21:00:00" -v period_end="2026-12-31 22:00:00"' \
--     < docs/compliance/dsa-transparency-counts.sql
--
-- Each result set is (section, item, value). Copy the values into the
-- template's matching section numbers.

\set ON_ERROR_STOP on
BEGIN READ ONLY;

-- ── 0. Controls ───────────────────────────────────────────────────────────────
-- 0.1 Positive control: the role can see past RLS. If `f`, stop — every count
--     below would be zero for the wrong reason.
SELECT '0.1' AS section, 'rls_bypassed' AS item,
       (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)::text AS value;

-- 0.2 Denominators for the whole table, so a period with zero rows can be told
--     apart from an empty or unreachable table.
SELECT '0.2' AS section, 'content_report_rows_all_time' AS item, count(*)::text AS value FROM "ContentReport"
UNION ALL
SELECT '0.2', 'moderation_action_rows_all_time', count(*)::text FROM "ModerationAction"
UNION ALL
SELECT '0.2', 'statement_of_reasons_rows_all_time', count(*)::text FROM "StatementOfReasons";

-- ── 1. Notices received (Art 15(1)(b)) ────────────────────────────────────────
-- 1.1 Total, and anonymous (Art 16 public form) vs signed-in.
SELECT '1.1' AS section,
       CASE WHEN "reporterUserId" IS NULL THEN 'anonymous' ELSE 'signed_in' END AS item,
       count(*)::text AS value
FROM "ContentReport"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2
UNION ALL
SELECT '1.1', 'total', count(*)::text
FROM "ContentReport"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
ORDER BY 2;

-- 1.2 By alleged type of illegal or incompatible content (reason code).
SELECT '1.2' AS section, "reasonCode"::text AS item, count(*)::text AS value
FROM "ContentReport"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2 ORDER BY 2;

-- 1.3 By kind of content reported.
SELECT '1.3' AS section, "subjectKind"::text AS item, count(*)::text AS value
FROM "ContentReport"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2 ORDER BY 2;

-- 1.4 Current status of the notices received in the period.
SELECT '1.4' AS section, "status"::text AS item, count(*)::text AS value
FROM "ContentReport"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2 ORDER BY 2;

-- 1.5 Median and 90th-percentile time from notice to FIRST decision, in hours.
--     Only notices that have a decision; 1.6 counts those that do not.
WITH first_action AS (
    SELECT r."id", r."createdAt" AS received, min(a."createdAt") AS decided
    FROM "ContentReport" r
    JOIN "ModerationAction" a ON a."reportId" = r."id"
    WHERE r."createdAt" >= :'period_start'::timestamp AND r."createdAt" < :'period_end'::timestamp
    GROUP BY r."id", r."createdAt"
)
SELECT '1.5' AS section, 'notices_decided' AS item, count(*)::text AS value FROM first_action
UNION ALL
SELECT '1.5', 'median_hours_to_decision',
       coalesce(round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM decided - received)) / 3600)::numeric, 1)::text, 'n/a')
FROM first_action
UNION ALL
SELECT '1.5', 'p90_hours_to_decision',
       coalesce(round((percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM decided - received)) / 3600)::numeric, 1)::text, 'n/a')
FROM first_action;

-- 1.6 Notices from the period still without any decision at the period end.
SELECT '1.6' AS section, 'undecided_at_period_end' AS item, count(*)::text AS value
FROM "ContentReport" r
WHERE r."createdAt" >= :'period_start'::timestamp AND r."createdAt" < :'period_end'::timestamp
  AND NOT EXISTS (
      SELECT 1 FROM "ModerationAction" a
      WHERE a."reportId" = r."id" AND a."createdAt" < :'period_end'::timestamp
  );

-- ── 2. Moderation decisions (Art 15(1)(b)–(c), (e)) ───────────────────────────
-- 2.1 By measure taken.
SELECT '2.1' AS section, "actionKind"::text AS item, count(*)::text AS value
FROM "ModerationAction"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2 ORDER BY 2;

-- 2.2 Basis: acting on a notice vs on own initiative (no linked report).
SELECT '2.2' AS section,
       CASE WHEN "reportId" IS NULL THEN 'own_initiative' ELSE 'on_notice' END AS item,
       count(*)::text AS value
FROM "ModerationAction"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2 ORDER BY 2;

-- 2.3 Automated vs human. `moderatorRef` is `auto:<rule>` for an automated
--     measure (channel auto-hide), otherwise a key generation or a user id —
--     the VALUE is never selected, only its class.
SELECT '2.3' AS section,
       CASE WHEN "moderatorRef" LIKE 'auto:%' THEN 'automated' ELSE 'human' END AS item,
       count(*)::text AS value
FROM "ModerationAction"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2 ORDER BY 2;

-- 2.4 By kind of content acted on.
SELECT '2.4' AS section, "subjectKind"::text AS item, count(*)::text AS value
FROM "ModerationAction"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
GROUP BY 2 ORDER BY 2;

-- ── 3. Statements of reasons (Art 17) ─────────────────────────────────────────
-- 3.1 Queued in the period, delivered by period end, still undelivered.
--     The email that a suspension was lifted uses the same table and explains no
--     restriction, so it is left out here and in 3.2.
SELECT '3.1' AS section, 'queued' AS item, count(*)::text AS value
FROM "StatementOfReasons"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
  AND "actionId" NOT IN (SELECT "id" FROM "ModerationAction" WHERE "actionKind" = 'ACCOUNT_SUSPENSION_LIFTED')
UNION ALL
SELECT '3.1', 'delivered_by_period_end', count(*)::text
FROM "StatementOfReasons"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
  AND "actionId" NOT IN (SELECT "id" FROM "ModerationAction" WHERE "actionKind" = 'ACCOUNT_SUSPENSION_LIFTED')
  AND "deliveredAt" IS NOT NULL AND "deliveredAt" < :'period_end'::timestamp
UNION ALL
SELECT '3.1', 'undelivered_at_period_end', count(*)::text
FROM "StatementOfReasons"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
  AND "actionId" NOT IN (SELECT "id" FROM "ModerationAction" WHERE "actionKind" = 'ACCOUNT_SUSPENSION_LIFTED')
  AND ("deliveredAt" IS NULL OR "deliveredAt" >= :'period_end'::timestamp);

-- 3.2 Median hours from queueing to delivery.
SELECT '3.2' AS section, 'median_hours_to_delivery' AS item,
       coalesce(round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM "deliveredAt" - "createdAt")) / 3600)::numeric, 2)::text, 'n/a') AS value
FROM "StatementOfReasons"
WHERE "createdAt" >= :'period_start'::timestamp AND "createdAt" < :'period_end'::timestamp
  AND "actionId" NOT IN (SELECT "id" FROM "ModerationAction" WHERE "actionKind" = 'ACCOUNT_SUSPENSION_LIFTED')
  AND "deliveredAt" IS NOT NULL;

-- 3.3 Decisions in the period with NO statement queued. `NONE` (looked, did
--     nothing) and `CONTENT_RESTORED` are listed separately because whether
--     they owe a statement is a legal question, not a query.
SELECT '3.3' AS section, a."actionKind"::text AS item, count(*)::text AS value
FROM "ModerationAction" a
WHERE a."createdAt" >= :'period_start'::timestamp AND a."createdAt" < :'period_end'::timestamp
  AND NOT EXISTS (SELECT 1 FROM "StatementOfReasons" s WHERE s."actionId" = a."id")
GROUP BY 2 ORDER BY 2;

ROLLBACK;
