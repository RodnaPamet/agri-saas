-- ParcelSoilAnalysis — a laboratory's soil report on one parcel (#4012).
--
-- Additive: one new table, nothing existing changes. Every figure is nullable
-- because a laboratory reports what was paid for; the usecase refuses a row with
-- none. Phosphorus and potassium carry the unit they were given in.
CREATE TABLE "ParcelSoilAnalysis" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "sampledOn" DATE NOT NULL,
    "laboratory" TEXT,
    "depthFromCm" INTEGER,
    "depthToCm" INTEGER,
    "phWater" DECIMAL(4,2),
    "phKcl" DECIMAL(4,2),
    "humusPct" DECIMAL(5,2),
    "mineralNitrogen" DECIMAL(8,2),
    "totalNitrogenPct" DECIMAL(6,3),
    "phosphorus" DECIMAL(8,2),
    "phosphorusUnit" TEXT,
    "potassium" DECIMAL(8,2),
    "potassiumUnit" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdByUserId" TEXT,
    "deletedAt" TIMESTAMP(3),
    "deletedByUserId" TEXT,

    CONSTRAINT "ParcelSoilAnalysis_pkey" PRIMARY KEY ("id")
);

-- The one read: a parcel's analyses, newest sample first.
CREATE INDEX "ParcelSoilAnalysis_tenantId_parcelId_sampledOn_idx"
    ON "ParcelSoilAnalysis"("tenantId", "parcelId", "sampledOn");

ALTER TABLE "ParcelSoilAnalysis" ADD CONSTRAINT "ParcelSoilAnalysis_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- With the farm in the key, so a row cannot point at another farm's parcel.
ALTER TABLE "ParcelSoilAnalysis" ADD CONSTRAINT "ParcelSoilAnalysis_parcelId_tenantId_fkey"
    FOREIGN KEY ("parcelId", "tenantId") REFERENCES "Parcel"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ParcelSoilAnalysis" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ParcelSoilAnalysis" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ParcelSoilAnalysis"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ParcelSoilAnalysis"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ParcelSoilAnalysis"
    USING (current_setting('role') != 'app_user');
