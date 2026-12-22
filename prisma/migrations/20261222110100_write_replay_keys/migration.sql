-- Exactly-once for four more records: the client's `Idempotency-Key`, stored on
-- the row it created, so a re-send after a lost answer returns that row instead
-- of recording the payment, delivery, contract or lot a second time. Same column
-- and index as "CostEntry" and "YieldRecord".
--
-- Additive: nullable, no default, no backfill. NULLs are distinct in a unique
-- index, so a write without the header is unconstrained, and the previous image
-- simply never sets it.

ALTER TABLE "LeasePayment" ADD COLUMN "clientMutationId" TEXT;
ALTER TABLE "GrainDelivery" ADD COLUMN "clientMutationId" TEXT;
ALTER TABLE "Contract" ADD COLUMN "clientMutationId" TEXT;
ALTER TABLE "InventoryLot" ADD COLUMN "clientMutationId" TEXT;

CREATE UNIQUE INDEX "LeasePayment_tenantId_clientMutationId_key" ON "LeasePayment"("tenantId", "clientMutationId");
CREATE UNIQUE INDEX "GrainDelivery_tenantId_clientMutationId_key" ON "GrainDelivery"("tenantId", "clientMutationId");
CREATE UNIQUE INDEX "Contract_tenantId_clientMutationId_key" ON "Contract"("tenantId", "clientMutationId");
CREATE UNIQUE INDEX "InventoryLot_tenantId_clientMutationId_key" ON "InventoryLot"("tenantId", "clientMutationId");
