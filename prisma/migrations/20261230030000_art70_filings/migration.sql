-- #4098: what a farm handed in as «Заявление по чл. 70», so that чл. 71 can be
-- told: what has changed since. Additive.
CREATE TABLE "Art70Filing" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "farmingYear" INTEGER NOT NULL,
    "ekatte" TEXT NOT NULL,
    "filedOn" DATE NOT NULL,
    "propertiesJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Art70Filing_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Art70Filing_tenantId_farmingYear_createdAt_idx" ON "Art70Filing"("tenantId", "farmingYear", "createdAt");
ALTER TABLE "Art70Filing" ADD CONSTRAINT "Art70Filing_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Art70Filing" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Art70Filing" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Art70Filing"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "Art70Filing"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "Art70Filing"
    USING (current_setting('role') != 'app_user');
