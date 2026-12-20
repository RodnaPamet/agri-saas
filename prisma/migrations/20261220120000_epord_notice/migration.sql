-- #3620 — beekeepers' notices prepared for ЕПОРД (БАБХ). Agrent prepares,
-- the farmer submits in ЕПОРД. Tenant-scoped, standard Class-A RLS.
--
-- Additive: a new table. No rollback inverse is required (see
-- deploy/rollback/README.md); the previous image never reads it.

CREATE TABLE "EpordNotice" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "products" JSONB NOT NULL,
    "blocks" JSONB NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EpordNotice_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "EpordNotice_tenantId_startAt_idx" ON "EpordNotice"("tenantId", "startAt");

ALTER TABLE "EpordNotice"
    ADD CONSTRAINT "EpordNotice_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "EpordNotice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "EpordNotice" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "EpordNotice"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "EpordNotice"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "EpordNotice"
    USING (current_setting('role') != 'app_user');
