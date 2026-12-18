-- #3575 (roadmap step 5) — landscape features ДЗЕС 8б asks a farm to keep,
-- detected from Meta's canopy-height map and confirmed by the farmer.
-- Tenant-scoped, standard Class-A RLS.

CREATE TYPE "LandscapeFeatureKind" AS ENUM ('SINGLE_TREE', 'TREE_ROW', 'TREE_GROUP', 'HEDGEROW');
CREATE TYPE "LandscapeFeatureStatus" AS ENUM ('SUGGESTED', 'CONFIRMED', 'DELETED');

CREATE TABLE "LandscapeFeature" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "kind" "LandscapeFeatureKind" NOT NULL,
    "status" "LandscapeFeatureStatus" NOT NULL DEFAULT 'SUGGESTED',
    "geometry" geometry(MultiPolygon, 4326),
    "areaM2" DOUBLE PRECISION NOT NULL,
    "lengthM" DOUBLE PRECISION NOT NULL,
    "widthM" DOUBLE PRECISION NOT NULL,
    "maxHeightM" DOUBLE PRECISION NOT NULL,
    "imageryDate" DATE,
    "source" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LandscapeFeature_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "LandscapeFeature_tenantId_parcelId_idx" ON "LandscapeFeature"("tenantId", "parcelId");
CREATE INDEX "LandscapeFeature_parcelId_status_idx" ON "LandscapeFeature"("parcelId", "status");
CREATE INDEX "LandscapeFeature_geometry_idx" ON "LandscapeFeature" USING GIST ("geometry");

ALTER TABLE "LandscapeFeature"
    ADD CONSTRAINT "LandscapeFeature_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LandscapeFeature"
    ADD CONSTRAINT "LandscapeFeature_parcelId_tenantId_fkey"
    FOREIGN KEY ("parcelId", "tenantId") REFERENCES "Parcel"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "LandscapeFeatureScan" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "outlineHash" TEXT NOT NULL,
    "tileKeys" TEXT[],
    "features" INTEGER NOT NULL,
    "woodlandM2" DOUBLE PRECISION NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LandscapeFeatureScan_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LandscapeFeatureScan_parcelId_key" ON "LandscapeFeatureScan"("parcelId");
CREATE UNIQUE INDEX "LandscapeFeatureScan_parcelId_tenantId_key" ON "LandscapeFeatureScan"("parcelId", "tenantId");
CREATE INDEX "LandscapeFeatureScan_tenantId_idx" ON "LandscapeFeatureScan"("tenantId");

ALTER TABLE "LandscapeFeatureScan"
    ADD CONSTRAINT "LandscapeFeatureScan_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LandscapeFeatureScan"
    ADD CONSTRAINT "LandscapeFeatureScan_parcelId_tenantId_fkey"
    FOREIGN KEY ("parcelId", "tenantId") REFERENCES "Parcel"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LandscapeFeature" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LandscapeFeature" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LandscapeFeature"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LandscapeFeature"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LandscapeFeature"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "LandscapeFeatureScan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LandscapeFeatureScan" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LandscapeFeatureScan"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LandscapeFeatureScan"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LandscapeFeatureScan"
    USING (current_setting('role') != 'app_user');
