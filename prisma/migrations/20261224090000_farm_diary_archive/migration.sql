-- The plant-protection diary of a deleted farm, kept three years after the
-- deletion while everything else is erased (owner decision 2026-12-24).
--
-- Tenantless: the farm is gone, and its key with it. The document and the name
-- are encrypted under the platform's key. Bypass-only: written by the erasure
-- job and read by an operator command, never by a request.
CREATE TABLE "FarmDiaryArchive" (
    "id"               TEXT NOT NULL,
    "erasedFarmId"     TEXT NOT NULL,
    "farmName"         TEXT NOT NULL,
    "farmDeletedAt"    TIMESTAMP(3) NOT NULL,
    "keepUntil"        TIMESTAMP(3) NOT NULL,
    "periodFrom"       TIMESTAMP(3) NOT NULL,
    "periodTo"         TIMESTAMP(3) NOT NULL,
    "pdfBase64"        TEXT NOT NULL,
    "pdfSha256"        TEXT NOT NULL,
    "treatmentCount"   INTEGER NOT NULL,
    "fertilizingCount" INTEGER NOT NULL,
    "observationCount" INTEGER NOT NULL,
    "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FarmDiaryArchive_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FarmDiaryArchive_erasedFarmId_key" ON "FarmDiaryArchive"("erasedFarmId");
CREATE INDEX "FarmDiaryArchive_keepUntil_idx" ON "FarmDiaryArchive"("keepUntil");

ALTER TABLE "FarmDiaryArchive" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FarmDiaryArchive" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "FarmDiaryArchive"
    USING (current_setting('role') != 'app_user');

ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'FARM_DIARY_OPENED';
