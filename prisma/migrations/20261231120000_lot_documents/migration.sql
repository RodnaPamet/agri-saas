-- Files of the farm's library that belong to an inventory lot (owner decision,
-- 31 December 2026). Additive: one new table, nothing changed or rewritten.
--
-- The previous image ignores it. A linked file stays protected from the
-- retention sweep under that image too, because linking moves the document's
-- own `expiresOn`, which the sweep already reads.
CREATE TABLE "LotDocument" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "lotId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LotDocument_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LotDocument_id_tenantId_key" ON "LotDocument"("id", "tenantId");
CREATE UNIQUE INDEX "LotDocument_tenantId_lotId_documentId_key" ON "LotDocument"("tenantId", "lotId", "documentId");
CREATE INDEX "LotDocument_tenantId_lotId_createdAt_idx" ON "LotDocument"("tenantId", "lotId", "createdAt");
CREATE INDEX "LotDocument_tenantId_documentId_createdAt_idx" ON "LotDocument"("tenantId", "documentId", "createdAt");
CREATE INDEX "LotDocument_createdByUserId_idx" ON "LotDocument"("createdByUserId");

ALTER TABLE "LotDocument" ADD CONSTRAINT "LotDocument_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Both ends carry the farm, so a link can never join two farms.
ALTER TABLE "LotDocument" ADD CONSTRAINT "LotDocument_lotId_tenantId_fkey" FOREIGN KEY ("lotId", "tenantId") REFERENCES "InventoryLot"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
-- A document's row outlives its bytes as a tombstone, so in ordinary use it is
-- never deleted. Erasing a farm does delete it, and the previous image, which
-- does not know this table, erases documents before lots: a key that refused
-- would stop that erasure for ever.
ALTER TABLE "LotDocument" ADD CONSTRAINT "LotDocument_documentId_tenantId_fkey" FOREIGN KEY ("documentId", "tenantId") REFERENCES "FarmDocument"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LotDocument" ADD CONSTRAINT "LotDocument_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LotDocument" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LotDocument" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LotDocument"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LotDocument"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LotDocument"
    USING (current_setting('role') != 'app_user');
