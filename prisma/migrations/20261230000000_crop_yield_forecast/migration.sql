-- #4085: a farm's expected yield for a crop and a harvest year, one number for
-- all its land with that crop. Additive.
CREATE TABLE "CropYieldForecast" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "commodityCanonical" TEXT NOT NULL,
    "harvestYear" INTEGER NOT NULL,
    "yieldKgPerHa" DECIMAL(10,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CropYieldForecast_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CropYieldForecast_yield" CHECK ("yieldKgPerHa" > 0)
);

CREATE UNIQUE INDEX "CropYieldForecast_tenantId_harvestYear_commodityCanonical_key" ON "CropYieldForecast"("tenantId", "harvestYear", "commodityCanonical");
ALTER TABLE "CropYieldForecast" ADD CONSTRAINT "CropYieldForecast_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CropYieldForecast" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CropYieldForecast" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CropYieldForecast"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "CropYieldForecast"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "CropYieldForecast"
    USING (current_setting('role') != 'app_user');
