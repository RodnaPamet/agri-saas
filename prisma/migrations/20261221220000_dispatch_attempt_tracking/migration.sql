-- #2574's shape, closed on two queues: a row that can never succeed no longer
-- holds a slot in every batch ahead of rows that can.
--
-- Additive only. Defaults of 0 / NULL describe every existing row truthfully:
-- nothing has recorded an attempt on any of them.
ALTER TABLE "StatementOfReasons" ADD COLUMN "deliveryAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "StatementOfReasons" ADD COLUMN "lastAttemptAt" TIMESTAMP(3);
ALTER TABLE "StatementOfReasons" ADD COLUMN "deliveryFailedAt" TIMESTAMP(3);
ALTER TABLE "StatementOfReasons" ADD COLUMN "lastFailureReason" TEXT;

CREATE INDEX "StatementOfReasons_deliveredAt_deliveryFailedAt_deliveryAtt_idx"
    ON "StatementOfReasons"("deliveredAt", "deliveryFailedAt", "deliveryAttempts", "createdAt");

ALTER TABLE "User" ADD COLUMN "erasureAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "erasureLastAttemptAt" TIMESTAMP(3);
