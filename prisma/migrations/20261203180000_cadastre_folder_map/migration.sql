-- #3333: the КАИС OpenData folder map. GLOBAL open data (no tenantId, no RLS),
-- like CadastreArchive and the #3307 lookup index. Additive only.

-- CreateTable
CREATE TABLE "CadastreSettlementFolder" (
    "id" TEXT NOT NULL,
    "ekatte" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "communePath" TEXT NOT NULL,
    "listedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CadastreSettlementFolder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CadastreFolderMap" (
    "id" TEXT NOT NULL,
    "completedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CadastreFolderMap_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CadastreSettlementFolder_ekatte_key" ON "CadastreSettlementFolder"("ekatte");

-- CreateIndex
CREATE INDEX "CadastreSettlementFolder_communePath_listedAt_idx" ON "CadastreSettlementFolder"("communePath", "listedAt");
