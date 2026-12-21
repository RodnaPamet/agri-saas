-- #3636 (owner, 2026-12-21): an owner's ideal share is of a cadastral ИМОТ,
-- not of one of the farm's fields — аренда contracts list land by КИ, and one
-- field often spans several имоти with different owners. And a lease contract
-- lists the имоти it covers («contracts gain owners»).
--
-- `LandOwnerShare.parcelId` is replaced by `propertyId`. Production held 0
-- `LandOwnerShare` rows when this was written (measured 2026-12-21), so the
-- column is dropped rather than migrated; the inverse is in
-- deploy/rollback/20261221200000_land_property.down.sql.

CREATE TABLE "LandProperty" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "cadastralId" TEXT NOT NULL,
    "areaDca" DECIMAL(12,4),
    "locality" TEXT,
    "landCategory" TEXT,
    "parcelId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "LandProperty_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LandProperty_area" CHECK ("areaDca" IS NULL OR "areaDca" > 0)
);

CREATE UNIQUE INDEX "LandProperty_id_tenantId_key" ON "LandProperty"("id", "tenantId");
CREATE INDEX "LandProperty_tenantId_cadastralId_idx" ON "LandProperty"("tenantId", "cadastralId");
ALTER TABLE "LandProperty" ADD CONSTRAINT "LandProperty_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LandProperty" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LandProperty" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LandProperty"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LandProperty"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LandProperty"
    USING (current_setting('role') != 'app_user');

-- Shares move from a field to an имот.
ALTER TABLE "LandOwnerShare" DROP CONSTRAINT "LandOwnerShare_parcelId_tenantId_fkey";
DROP INDEX "LandOwnerShare_ownerId_parcelId_key";
DROP INDEX "LandOwnerShare_tenantId_parcelId_idx";
DELETE FROM "LandOwnerShare";
ALTER TABLE "LandOwnerShare" DROP COLUMN "parcelId";
ALTER TABLE "LandOwnerShare" ADD COLUMN "propertyId" TEXT NOT NULL;
CREATE UNIQUE INDEX "LandOwnerShare_ownerId_propertyId_key" ON "LandOwnerShare"("ownerId", "propertyId");
CREATE INDEX "LandOwnerShare_tenantId_propertyId_idx" ON "LandOwnerShare"("tenantId", "propertyId");
ALTER TABLE "LandOwnerShare" ADD CONSTRAINT "LandOwnerShare_propertyId_tenantId_fkey" FOREIGN KEY ("propertyId", "tenantId") REFERENCES "LandProperty"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "LeaseProperty" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "leaseId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaseProperty_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LeaseProperty_leaseId_propertyId_key" ON "LeaseProperty"("leaseId", "propertyId");
CREATE INDEX "LeaseProperty_tenantId_propertyId_idx" ON "LeaseProperty"("tenantId", "propertyId");
ALTER TABLE "LeaseProperty" ADD CONSTRAINT "LeaseProperty_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaseProperty" ADD CONSTRAINT "LeaseProperty_leaseId_tenantId_fkey" FOREIGN KEY ("leaseId", "tenantId") REFERENCES "ParcelLease"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeaseProperty" ADD CONSTRAINT "LeaseProperty_propertyId_tenantId_fkey" FOREIGN KEY ("propertyId", "tenantId") REFERENCES "LandProperty"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LeaseProperty" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LeaseProperty" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LeaseProperty"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LeaseProperty"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LeaseProperty"
    USING (current_setting('role') != 'app_user');
