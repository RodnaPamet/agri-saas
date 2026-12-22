-- #3636 (owner, 2026-12-22): rent is paid out per PERSON for a season, not per
-- contract. Additive: a new table and enum; `LeasePayment` is untouched and the
-- payments already recorded per contract go on counting.

CREATE TYPE "RentPayoutMethod" AS ENUM ('CASH', 'BANK');

CREATE TABLE "OwnerRentPayout" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "seasonYear" INTEGER NOT NULL,
    "number" INTEGER NOT NULL,
    "amountEur" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "amountKg" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "convertedKg" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "convertedEur" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "pricePerTonneEur" DECIMAL(12,2),
    "method" "RentPayoutMethod",
    "cadastralIds" TEXT[],
    "paidAt" TIMESTAMP(3) NOT NULL,
    "receivedBy" TEXT,
    "note" TEXT,
    "clientMutationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "OwnerRentPayout_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "OwnerRentPayout_amounts" CHECK (
        "amountEur" >= 0 AND "amountKg" >= 0 AND "convertedKg" >= 0 AND "convertedEur" >= 0
        AND "amountEur" + "amountKg" + "convertedKg" > 0
    ),
    -- Kg paid in money always say at what price, and nothing else does.
    CONSTRAINT "OwnerRentPayout_price" CHECK (
        ("convertedKg" = 0) = ("pricePerTonneEur" IS NULL)
        AND ("pricePerTonneEur" IS NULL OR "pricePerTonneEur" > 0)
    )
);

CREATE UNIQUE INDEX "OwnerRentPayout_id_tenantId_key" ON "OwnerRentPayout"("id", "tenantId");
CREATE UNIQUE INDEX "OwnerRentPayout_tenantId_number_key" ON "OwnerRentPayout"("tenantId", "number");
CREATE UNIQUE INDEX "OwnerRentPayout_tenantId_clientMutationId_key" ON "OwnerRentPayout"("tenantId", "clientMutationId");
CREATE INDEX "OwnerRentPayout_tenantId_seasonYear_idx" ON "OwnerRentPayout"("tenantId", "seasonYear");
CREATE INDEX "OwnerRentPayout_tenantId_ownerId_idx" ON "OwnerRentPayout"("tenantId", "ownerId");
ALTER TABLE "OwnerRentPayout" ADD CONSTRAINT "OwnerRentPayout_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OwnerRentPayout" ADD CONSTRAINT "OwnerRentPayout_ownerId_tenantId_fkey" FOREIGN KEY ("ownerId", "tenantId") REFERENCES "LandOwner"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "OwnerRentPayout" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OwnerRentPayout" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "OwnerRentPayout"
    USING ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY tenant_isolation_insert ON "OwnerRentPayout"
    FOR INSERT WITH CHECK ("tenantId" = current_setting('app.tenant_id', true)::text);
CREATE POLICY superuser_bypass ON "OwnerRentPayout"
    USING (current_setting('role') != 'app_user');
