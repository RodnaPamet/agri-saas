-- Dictation is on by default (owner, 2026-12-26). It was open to one farm until
-- today, and that farm has it on: a `false` here is the old default, and no
-- farm's choice.
ALTER TABLE "TenantModuleSettings" ALTER COLUMN "voiceEnabled" SET DEFAULT true;
UPDATE "TenantModuleSettings" SET "voiceEnabled" = true WHERE "voiceEnabled" = false;

-- The spoken answers, off until an owner or an admin turns them on.
ALTER TABLE "TenantModuleSettings" ADD COLUMN "aiVoiceEnabled" BOOLEAN NOT NULL DEFAULT false;
