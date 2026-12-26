-- ═══════════════════════════════════════════════════════════════════════
-- ROLLBACK — undo `20261226100000_romanian_sunflower_is_eur`
-- ═══════════════════════════════════════════════════════════════════════
--
-- Run it WITH an image rollback past this migration. The previous image pulls
-- Romanian sunflower as RON/t, and the currency is part of a series' key, so
-- without this it would start a second series and split the history in two.
--
-- RESTORES the RON label, which is wrong but is what that image expects.
-- LOSES nothing: no amount is touched. `migrate deploy` rolls forward again.

BEGIN;

UPDATE "MarketPriceSeries" AS s
   SET "currency" = 'RON', "unit" = 'RON/t'
 WHERE s."source" = 'ec-agrifood'
   AND s."commodity" = 'sunflower'
   AND s."region" = 'RO'
   AND s."currency" = 'EUR'
   AND s."unit" = 'EUR/t'
   AND NOT EXISTS (
        SELECT 1 FROM "MarketPriceSeries" t
         WHERE t."source" = s."source" AND t."commodity" = s."commodity"
           AND t."region" = s."region" AND t."stage" IS NOT DISTINCT FROM s."stage"
           AND t."currency" = 'RON' AND t."unit" = 'RON/t');

DELETE FROM "_prisma_migrations"
 WHERE "migration_name" = '20261226100000_romanian_sunflower_is_eur';

COMMIT;
