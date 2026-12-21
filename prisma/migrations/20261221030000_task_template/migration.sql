-- #3656 — a farm's own task templates («Запази като шаблон»). One
-- tenant-scoped table, standard Class-A RLS. `description` is encrypted by
-- the application, as `Task.description` is.
--
-- Additive: a new table only. No rollback inverse is required (see
-- deploy/rollback/README.md); the previous image never reads it.

CREATE TABLE "TaskTemplate" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "farmTaskType" TEXT NOT NULL,
    "operationType" "FieldOperationType",
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TaskTemplate_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TaskTemplate_tenantId_createdAt_idx" ON "TaskTemplate"("tenantId", "createdAt");

ALTER TABLE "TaskTemplate" ADD CONSTRAINT "TaskTemplate_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TaskTemplate" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TaskTemplate" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "TaskTemplate"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "TaskTemplate"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "TaskTemplate"
    USING (current_setting('role') != 'app_user');
