-- Weekly Connected Farms: the social plan's main success number (#1203 §5).
--
-- "Farms whose member got a reply from a different farm", counted per week.
-- Targets: at least 30 in beta, at least 300 within 90 days of launch.
-- See docs/runbooks/weekly-connected-farms.md.
--
-- WHAT COUNTS AS A REPLY
--   channel         a reply (parentPostId) to somebody's post, by another person
--                   from another farm. Automatic cards are not anybody's post.
--   direct_message  a message in a conversation where the other person had
--                   already written. The opening message is not a reply.
--   exchange        a message in a «Борса» thread where the other farm had
--                   already written.
-- The farm counted is the one that RECEIVED the reply. Something the author
-- deleted still counts: the reply happened. Something moderation took down
-- does not: spam is not a connection.
--
-- COUNTS ONLY. No query prints a name, a text, a user id or a farm id.
--
-- READ-ONLY: everything runs inside a READ ONLY transaction that is rolled
-- back.
--
-- WHO RUNS IT: the database owner role inside the `agrent-db` container. Every
-- table here is under RLS, so through the application role each count would
-- read ZERO and look like nobody ever answered anybody. Check 0.1 is the
-- positive control: it must print `true`.
--
-- WEEKS run Monday to Sunday, Europe/Sofia. `since` is any date; the report
-- starts with the week that date falls in. The week still running is printed
-- with `_incomplete`.
--
--   sudo docker exec -i agrent-db sh -c 'psql -v ON_ERROR_STOP=1 \
--     -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
--     -v since="2026-11-30"' \
--     < docs/runbooks/weekly-connected-farms.sql
--
-- Each result set is (section, item, value).

\set ON_ERROR_STOP on
BEGIN READ ONLY;

-- ── 0. Controls ───────────────────────────────────────────────────────────────
-- 0.1 The role sees past RLS. If `false`, stop.
SELECT '0.1' AS section, 'rls_bypassed' AS item,
       (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)::text AS value;

-- 0.2 Denominators, so an empty table is not read as "nobody answered".
SELECT '0.2' AS section, 'channel_reply_rows_all_time' AS item, count(*)::text AS value
FROM "ChannelPost" WHERE "parentPostId" IS NOT NULL
UNION ALL
SELECT '0.2', 'direct_message_rows_all_time', count(*)::text FROM "DirectMessage"
UNION ALL
SELECT '0.2', 'exchange_message_rows_all_time', count(*)::text FROM "ExchangeMessage";

-- ── 1. to 3. ──────────────────────────────────────────────────────────────────
-- One statement, because a READ ONLY transaction refuses a temporary table and
-- three copies of these joins would drift apart.
WITH replies AS (
    SELECT 'channel' AS surface, r."createdAt" AS at,
           p."authorTenantId" AS farm, r."authorTenantId" AS from_farm
    FROM "ChannelPost" r
    JOIN "ChannelPost" p ON p.id = r."parentPostId"
    WHERE p."kind" <> 'CARD'
      AND r."authorUserId" <> p."authorUserId"
      AND r."removedByModerationAt" IS NULL AND r."autoHiddenAt" IS NULL
    UNION ALL
    SELECT 'direct_message', m."createdAt", other."farmTenantId", sender."farmTenantId"
    FROM "DirectMessage" m
    JOIN "ConversationParticipant" sender
      ON sender."conversationId" = m."conversationId" AND sender."userId" = m."senderUserId"
    JOIN "ConversationParticipant" other
      ON other."conversationId" = m."conversationId" AND other."userId" <> m."senderUserId"
    WHERE EXISTS (
        SELECT 1 FROM "DirectMessage" e
        WHERE e."conversationId" = m."conversationId"
          AND e."senderUserId" = other."userId"
          AND e."createdAt" < m."createdAt")
    UNION ALL
    SELECT DISTINCT 'exchange', m."createdAt", e."senderTenantId", m."senderTenantId"
    FROM "ExchangeMessage" m
    JOIN "ExchangeMessage" e
      ON e."threadId" = m."threadId"
     AND e."createdAt" < m."createdAt"
     AND e."senderUserId" <> m."senderUserId"
     AND e."senderTenantId" <> m."senderTenantId"
    WHERE m."removedByModerationAt" IS NULL
), dated AS (
    SELECT surface, farm, from_farm,
           date_trunc('week', at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Sofia')::date AS week
    FROM replies
), bounds AS (
    SELECT date_trunc('week', :'since'::timestamp)::date AS first_week,
           date_trunc('week', now() AT TIME ZONE 'Europe/Sofia')::date AS this_week
), weeks AS (
    -- Every week, so one with no replies prints 0 instead of going missing.
    SELECT g::date AS week,
           g::date::text || CASE WHEN g::date = b.this_week THEN '_incomplete' ELSE '' END AS label
    FROM bounds b, generate_series(b.first_week::timestamp, b.this_week::timestamp, interval '7 days') g
), connected AS (
    SELECT surface, farm, week FROM dated WHERE farm <> from_farm
)
-- 1. Replies whose farm is not recorded on one side. They are in no count
--    below, so if this is large, the number is an UNDERCOUNT; say so.
SELECT '1' AS section, 'replies_without_a_farm' AS item, count(*)::text AS value
FROM dated, bounds
WHERE dated.week >= bounds.first_week AND (farm IS NULL OR from_farm IS NULL)
UNION ALL
-- 2. The number itself: distinct farms per week, all three places together.
SELECT '2', 'connected_farms_' || w.label, count(DISTINCT c.farm)::text
FROM weeks w LEFT JOIN connected c ON c.week = w.week
GROUP BY w.label
UNION ALL
-- 3. The same, per place. These do NOT add up to section 2: a farm answered in
--    two places is one connected farm.
SELECT '3', s.surface || '_' || w.label, count(DISTINCT c.farm)::text
FROM weeks w
CROSS JOIN (VALUES ('channel'), ('direct_message'), ('exchange')) s(surface)
LEFT JOIN connected c ON c.week = w.week AND c.surface = s.surface
GROUP BY s.surface, w.label
ORDER BY 1, 2;

ROLLBACK;
