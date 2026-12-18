-- #3582 (roadmap step 6) — one month of Sentinel-2 NDVI per parcel, from the
-- public archive on AWS. Tenant-scoped, standard Class-A RLS.

CREATE TABLE "ParcelNdviMonth" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "sceneId" TEXT,
    "acquiredOn" DATE,
    "clearShare" DOUBLE PRECISION,
    "rast" raster,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelNdviMonth_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ParcelNdviMonth_parcelId_month_key" ON "ParcelNdviMonth"("parcelId", "month");
CREATE INDEX "ParcelNdviMonth_tenantId_parcelId_idx" ON "ParcelNdviMonth"("tenantId", "parcelId");

ALTER TABLE "ParcelNdviMonth"
    ADD CONSTRAINT "ParcelNdviMonth_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ParcelNdviMonth"
    ADD CONSTRAINT "ParcelNdviMonth_parcelId_tenantId_fkey"
    FOREIGN KEY ("parcelId", "tenantId") REFERENCES "Parcel"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ParcelNdviMonth" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ParcelNdviMonth" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ParcelNdviMonth"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "ParcelNdviMonth"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "ParcelNdviMonth"
    USING (current_setting('role') != 'app_user');
