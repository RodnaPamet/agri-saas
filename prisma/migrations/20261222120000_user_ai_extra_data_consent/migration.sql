-- Owner ruling 2026-12-22: a second AI switch, «Асистентът да вижда данните на
-- стопанството». Additive and nullable, with NO backfill: NULL means off, and
-- nobody has turned it on yet.
ALTER TABLE "User" ADD COLUMN "aiExtraDataConsentAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN "aiExtraDataConsentVersion" TEXT;
