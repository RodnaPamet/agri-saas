-- The day a farm's stock count starts (uses before it are already counted), and
-- why a completed line's use is not on the stock ledger.
--
-- Additive: both nullable, no default, no backfill. NULL keeps today's rules
-- (a completed task is deducted, a diary record is not), and the previous image
-- never reads either column.

ALTER TABLE "Tenant" ADD COLUMN "stockUseFrom" DATE;
ALTER TABLE "OperationParcel" ADD COLUMN "stockNote" TEXT;
