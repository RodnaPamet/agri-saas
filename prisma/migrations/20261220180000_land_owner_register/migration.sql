-- #3636 — the «Аренда» owners and heirs register (owner 2026-12-20: first).
-- Three tenant-scoped tables, standard Class-A RLS. No ЕГН is stored; name,
-- address, phone and notes are encrypted by the application.
--
-- Additive: new tables only. No rollback inverse is required (see
-- deploy/rollback/README.md); the previous image never reads them.

CREATE TABLE "LandOwner" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "address" TEXT,
    "phone" TEXT,
    "notes" TEXT,
    "deceasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "LandOwner_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LandOwnerShare" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "shareNumerator" INTEGER NOT NULL,
    "shareDenominator" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LandOwnerShare_pkey" PRIMARY KEY ("id"),
    -- A share is a proper fraction of the whole: 0 < n ≤ d.
    CONSTRAINT "LandOwnerShare_fraction" CHECK ("shareNumerator" > 0 AND "shareDenominator" > 0 AND "shareNumerator" <= "shareDenominator")
);

CREATE TABLE "LandOwnerHeir" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "deceasedId" TEXT NOT NULL,
    "heirId" TEXT NOT NULL,
    "shareNumerator" INTEGER NOT NULL,
    "shareDenominator" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LandOwnerHeir_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LandOwnerHeir_fraction" CHECK ("shareNumerator" > 0 AND "shareDenominator" > 0 AND "shareNumerator" <= "shareDenominator"),
    CONSTRAINT "LandOwnerHeir_not_self" CHECK ("deceasedId" <> "heirId")
);

CREATE UNIQUE INDEX "LandOwner_id_tenantId_key" ON "LandOwner"("id", "tenantId");
CREATE INDEX "LandOwner_tenantId_deletedAt_idx" ON "LandOwner"("tenantId", "deletedAt");
CREATE UNIQUE INDEX "LandOwnerShare_ownerId_parcelId_key" ON "LandOwnerShare"("ownerId", "parcelId");
CREATE INDEX "LandOwnerShare_tenantId_parcelId_idx" ON "LandOwnerShare"("tenantId", "parcelId");
CREATE INDEX "LandOwnerShare_tenantId_ownerId_idx" ON "LandOwnerShare"("tenantId", "ownerId");
CREATE UNIQUE INDEX "LandOwnerHeir_deceasedId_heirId_key" ON "LandOwnerHeir"("deceasedId", "heirId");
CREATE INDEX "LandOwnerHeir_tenantId_deceasedId_idx" ON "LandOwnerHeir"("tenantId", "deceasedId");
CREATE INDEX "LandOwnerHeir_tenantId_heirId_idx" ON "LandOwnerHeir"("tenantId", "heirId");

ALTER TABLE "LandOwner" ADD CONSTRAINT "LandOwner_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LandOwnerShare" ADD CONSTRAINT "LandOwnerShare_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LandOwnerShare" ADD CONSTRAINT "LandOwnerShare_ownerId_tenantId_fkey" FOREIGN KEY ("ownerId", "tenantId") REFERENCES "LandOwner"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LandOwnerShare" ADD CONSTRAINT "LandOwnerShare_parcelId_tenantId_fkey" FOREIGN KEY ("parcelId", "tenantId") REFERENCES "Parcel"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LandOwnerHeir" ADD CONSTRAINT "LandOwnerHeir_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LandOwnerHeir" ADD CONSTRAINT "LandOwnerHeir_deceasedId_tenantId_fkey" FOREIGN KEY ("deceasedId", "tenantId") REFERENCES "LandOwner"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LandOwnerHeir" ADD CONSTRAINT "LandOwnerHeir_heirId_tenantId_fkey" FOREIGN KEY ("heirId", "tenantId") REFERENCES "LandOwner"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "LandOwner" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LandOwner" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LandOwner"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LandOwner"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LandOwner"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "LandOwnerShare" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LandOwnerShare" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LandOwnerShare"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LandOwnerShare"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LandOwnerShare"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "LandOwnerHeir" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LandOwnerHeir" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "LandOwnerHeir"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "LandOwnerHeir"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "LandOwnerHeir"
    USING (current_setting('role') != 'app_user');
