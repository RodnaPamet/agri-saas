-- #3806: since when nothing uses a public-page image. NULL on every existing
-- row, so nothing is due until 30 days after the first run has looked. Additive
-- and nullable: the previous image ignores it.
ALTER TABLE "FileRecord" ADD COLUMN "unusedSince" TIMESTAMP(3);
