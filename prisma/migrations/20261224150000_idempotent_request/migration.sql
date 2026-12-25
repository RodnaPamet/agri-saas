-- #3896 — one place that remembers which `Idempotency-Key` made which record,
-- for the creates that have no key column of their own. One tenant-scoped
-- table, standard Class-A RLS.
--
-- Additive: a new table only. No rollback inverse is required (see
-- deploy/rollback/README.md); the previous image never reads it.

CREATE TABLE "IdempotentRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdempotentRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IdempotentRequest_tenantId_key_key" ON "IdempotentRequest"("tenantId", "key");
CREATE INDEX "IdempotentRequest_tenantId_createdAt_idx" ON "IdempotentRequest"("tenantId", "createdAt");

ALTER TABLE "IdempotentRequest" ADD CONSTRAINT "IdempotentRequest_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "IdempotentRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "IdempotentRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "IdempotentRequest"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "IdempotentRequest"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "IdempotentRequest"
    USING (current_setting('role') != 'app_user');
