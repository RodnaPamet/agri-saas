-- Romanian sunflower prices from the EC feed are in euro and were labelled lei.
-- Only the label changes, never an amount: over 265 weeks they match the
-- Bulgarian EUR price, and in lei they would be about five times higher.
--
-- A series that already has a EUR twin is left alone, because the two would
-- collide on the natural key and stop the deployment. There is none today.
UPDATE "MarketPriceSeries" AS s
   SET "currency" = 'EUR', "unit" = 'EUR/t'
 WHERE s."source" = 'ec-agrifood'
   AND s."commodity" = 'sunflower'
   AND s."region" = 'RO'
   AND s."currency" = 'RON'
   AND s."unit" = 'RON/t'
   AND NOT EXISTS (
        SELECT 1 FROM "MarketPriceSeries" t
         WHERE t."source" = s."source" AND t."commodity" = s."commodity"
           AND t."region" = s."region" AND t."stage" IS NOT DISTINCT FROM s."stage"
           AND t."currency" = 'EUR' AND t."unit" = 'EUR/t');
