-- #3765 — merging a person entered twice in «Аренда».
--
-- The merged person's payouts move to the entry that is kept. Their receipts
-- are already on paper under the old entry's name, so each moved payout
-- remembers the entry its receipt was issued to.
--
-- Additive: one nullable column. No rollback inverse is required (see
-- deploy/rollback/README.md); the previous image never reads it.

ALTER TABLE "OwnerRentPayout" ADD COLUMN "receiptOwnerId" TEXT;
CREATE INDEX "OwnerRentPayout_tenantId_receiptOwnerId_idx" ON "OwnerRentPayout"("tenantId", "receiptOwnerId");
ALTER TABLE "OwnerRentPayout" ADD CONSTRAINT "OwnerRentPayout_receiptOwnerId_tenantId_fkey" FOREIGN KEY ("receiptOwnerId", "tenantId") REFERENCES "LandOwner"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
