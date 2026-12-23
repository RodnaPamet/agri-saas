-- A moderator can take a public farm page down (owner ruling 2026-12-21).
--
-- Additive and nullable, with NO backfill: NULL means "no moderation decision
-- is holding this page down", which is the truth for every farm today. It is a
-- platform OVERRIDE on top of the owner's own `published` switch rather than a
-- reuse of it, so an owner cannot clear it by publishing again, and a restore
-- knows whether the owner still wanted the page up.
ALTER TABLE "FarmBrand" ADD COLUMN "removedByModerationAt" TIMESTAMP(3);
