-- #3848: a signed-in reporter is told what became of their notice (DSA Art
-- 16(5)). NULL on "outcomeNotifiedAt" is the queue. Additive only: nothing has
-- been sent for any existing row, which is what 0 / NULL say.
ALTER TABLE "ContentReport" ADD COLUMN "outcomeNotifiedAt" TIMESTAMP(3);
ALTER TABLE "ContentReport" ADD COLUMN "outcomeAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ContentReport" ADD COLUMN "outcomeLastAttemptAt" TIMESTAMP(3);
ALTER TABLE "ContentReport" ADD COLUMN "outcomeFailedAt" TIMESTAMP(3);
