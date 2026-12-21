-- App Store 5.1.2(i) / owner ruling 2026-12-21: ask once before a person's
-- first AI request leaves for the external provider.
--
-- Additive and nullable, with NO backfill: a NULL means "this person has not
-- agreed", which is the truth for every account that exists today.
ALTER TABLE "User" ADD COLUMN "aiConsentAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "aiConsentVersion" TEXT;
