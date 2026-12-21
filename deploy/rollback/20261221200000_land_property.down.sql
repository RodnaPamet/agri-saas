-- ═══════════════════════════════════════════════════════════════════════
-- ROLLBACK — undo `20261221200000_land_property`
-- ═══════════════════════════════════════════════════════════════════════
--
-- WHY THIS FILE EXISTS
--
-- The forward migration DROPS `LandOwnerShare.parcelId`, which the previous
-- image's Prisma client names in every share read, so an image-only rollback
-- would fail outright on the land register's pages.
--
-- RESTORES: the `parcelId` column and its index, unique key and foreign key,
-- exactly as `20261220180000_land_owner_register` made them; drops
-- `LeaseProperty` and `LandProperty`.
--
-- DOES NOT RESTORE: share rows. A share recorded against an имот has no field
-- to go back to, so every share is deleted — the register's people and heirs
-- stay. Production held 0 share rows when the forward migration was written.
--
-- Reversible as a cycle: down → up → down all work.

BEGIN;

DROP TABLE IF EXISTS "LeaseProperty";

ALTER TABLE "LandOwnerShare" DROP CONSTRAINT IF EXISTS "LandOwnerShare_propertyId_tenantId_fkey";
DROP INDEX IF EXISTS "LandOwnerShare_ownerId_propertyId_key";
DROP INDEX IF EXISTS "LandOwnerShare_tenantId_propertyId_idx";
DELETE FROM "LandOwnerShare";
ALTER TABLE "LandOwnerShare" DROP COLUMN IF EXISTS "propertyId";
ALTER TABLE "LandOwnerShare" ADD COLUMN IF NOT EXISTS "parcelId" TEXT NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "LandOwnerShare_ownerId_parcelId_key" ON "LandOwnerShare"("ownerId", "parcelId");
CREATE INDEX IF NOT EXISTS "LandOwnerShare_tenantId_parcelId_idx" ON "LandOwnerShare"("tenantId", "parcelId");
ALTER TABLE "LandOwnerShare" ADD CONSTRAINT "LandOwnerShare_parcelId_tenantId_fkey" FOREIGN KEY ("parcelId", "tenantId") REFERENCES "Parcel"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

DROP TABLE IF EXISTS "LandProperty";

-- ── Bookkeeping ──────────────────────────────────────────────────────
-- Without this a later roll-forward silently skips the migration and leaves
-- new code on the old schema.
DELETE FROM "_prisma_migrations"
 WHERE "migration_name" = '20261221200000_land_property';

COMMIT;
