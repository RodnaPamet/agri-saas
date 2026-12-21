-- #3636 (owner, 2026-12-21): rent calculation. A lease's имот may carry its
-- own rent per дка, and a farm types one price per tonne a season for rent in
-- kind. Both additive; nothing existing changes.

ALTER TABLE "LeaseProperty" ADD COLUMN "rentAmount" DECIMAL(14,2);
ALTER TABLE "LeaseProperty" ADD CONSTRAINT "LeaseProperty_rent" CHECK ("rentAmount" IS NULL OR "rentAmount" >= 0);

CREATE TABLE "RentProducePrice" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "seasonYear" INTEGER NOT NULL,
    "pricePerTonneEur" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RentProducePrice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RentProducePrice_price" CHECK ("pricePerTonneEur" > 0)
);

CREATE UNIQUE INDEX "RentProducePrice_tenantId_seasonYear_key" ON "RentProducePrice"("tenantId", "seasonYear");
ALTER TABLE "RentProducePrice" ADD CONSTRAINT "RentProducePrice_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RentProducePrice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RentProducePrice" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "RentProducePrice"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "RentProducePrice"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "RentProducePrice"
    USING (current_setting('role') != 'app_user');
