-- Which of the three AI voices reads a farm's answers (owner, 2026-12-26).
-- Every farm keeps the one it has.
ALTER TABLE "TenantModuleSettings" ADD COLUMN "aiVoiceName" TEXT NOT NULL DEFAULT 'sulafat';
