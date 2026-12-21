-- #3661 — a farm's own map markers: a point, a note and an optional photo.
-- One tenant-scoped table, standard Class-A RLS. `note` is encrypted by the
-- application.
--
-- Additive: a new table only. No rollback inverse is required.

CREATE TABLE "FarmMarker" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lon" DOUBLE PRECISION NOT NULL,
    "note" TEXT NOT NULL,
    "photoFileRecordId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FarmMarker_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FarmMarker_point" CHECK ("lat" BETWEEN -90 AND 90 AND "lon" BETWEEN -180 AND 180)
);

CREATE INDEX "FarmMarker_tenantId_createdAt_idx" ON "FarmMarker"("tenantId", "createdAt");

ALTER TABLE "FarmMarker" ADD CONSTRAINT "FarmMarker_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "FarmMarker" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FarmMarker" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "FarmMarker"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "FarmMarker"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "FarmMarker"
    USING (current_setting('role') != 'app_user');
