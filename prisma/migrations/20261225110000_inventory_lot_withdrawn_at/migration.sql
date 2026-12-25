-- A harvest recorded by mistake can be withdrawn: its lot is marked, so it stops
-- ending its field's season and the lot trace can say so. Nullable, no default,
-- no backfill: the previous image neither reads nor writes it.
ALTER TABLE "InventoryLot" ADD COLUMN "withdrawnAt" TIMESTAMP(3);
