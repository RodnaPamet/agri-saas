-- Dictation (#3901, #3902). Additive: nobody has agreed yet, every farm starts
-- off, and no existing usage row has seconds.
ALTER TABLE "User" ADD COLUMN "voiceConsentAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "voiceConsentVersion" TEXT;
ALTER TABLE "TenantModuleSettings" ADD COLUMN "voiceEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AiUsageEvent" ADD COLUMN "billedSeconds" INTEGER;
