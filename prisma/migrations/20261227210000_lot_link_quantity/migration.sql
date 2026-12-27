-- How much of the source went over a link (#4038): kept for a blend, in the unit
-- its lots share. Null for a harvest's inputs and for every link written before.
ALTER TABLE "LotLink" ADD COLUMN "quantity" DECIMAL(16,4);
