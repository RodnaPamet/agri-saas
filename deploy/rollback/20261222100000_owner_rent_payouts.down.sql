-- ═══════════════════════════════════════════════════════════════════════
-- ROLLBACK — undo `20261222100000_owner_rent_payouts`
-- ═══════════════════════════════════════════════════════════════════════
--
-- The forward migration is additive (a new table and enum), so an image-only
-- rollback works; this file is for a full schema rollback.
--
-- DROPS: `OwnerRentPayout` — every rent payout recorded per person, with its
-- receipt number. All of it is lost: export it first.

BEGIN;

DROP TABLE IF EXISTS "OwnerRentPayout";
DROP TYPE IF EXISTS "RentPayoutMethod";

DELETE FROM "_prisma_migrations"
 WHERE "migration_name" = '20261222100000_owner_rent_payouts';

COMMIT;
