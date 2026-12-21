-- ═══════════════════════════════════════════════════════════════════════
-- ROLLBACK — undo `20261221220000_rent_by_owner`
-- ═══════════════════════════════════════════════════════════════════════
--
-- The forward migration is additive (a nullable column and a new table), so
-- an image-only rollback works; this file is for a full schema rollback.
--
-- DROPS: `RentProducePrice` (the farm's typed prices for rent in kind) and
-- `LeaseProperty.rentAmount` (per-имот rent overrides). Both are lost.

BEGIN;

DROP TABLE IF EXISTS "RentProducePrice";
ALTER TABLE "LeaseProperty" DROP CONSTRAINT IF EXISTS "LeaseProperty_rent";
ALTER TABLE "LeaseProperty" DROP COLUMN IF EXISTS "rentAmount";

DELETE FROM "_prisma_migrations"
 WHERE "migration_name" = '20261221220000_rent_by_owner';

COMMIT;
