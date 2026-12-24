-- ═══════════════════════════════════════════════════════════════════════
-- ROLLBACK — undo `20261224120000_log_entry_delete_keeps_the_ledger`
-- ═══════════════════════════════════════════════════════════════════════
--
-- Run it WITH an image rollback past this migration, not only for a full
-- schema rollback. The previous image does not return the stock of a deleted
-- diary record; it relied on these two keys to refuse the delete. Without them
-- its delete succeeds and the stock stays deducted, silently.
--
-- RESTORES the keys from "StockTransaction" and "LotLink" to "LogEntry", as
-- they were. After it an entry that moved stock cannot be deleted at all, which
-- is the defect the migration fixed, and is the safe one of the two.
--
-- NOT VALID, and it has to stay so. Entries deleted since the migration left
-- movements that name them, and the ledger is append-only, so those rows can
-- be neither corrected nor removed. The keys hold for every row written and
-- every entry deleted from now on.
--
-- "YieldRecord" is left alone. Its key only nulls the link on a delete now,
-- which the previous image can live with; its old action could not run.
--
-- LOSES nothing. `migrate deploy` rolls forward again from here.

BEGIN;

ALTER TABLE "StockTransaction" ADD CONSTRAINT "StockTransaction_logEntryId_tenantId_fkey"
    FOREIGN KEY ("logEntryId", "tenantId") REFERENCES "LogEntry"("id", "tenantId")
    ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
ALTER TABLE "LotLink" ADD CONSTRAINT "LotLink_logEntryId_tenantId_fkey"
    FOREIGN KEY ("logEntryId", "tenantId") REFERENCES "LogEntry"("id", "tenantId")
    ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

DELETE FROM "_prisma_migrations"
 WHERE "migration_name" = '20261224120000_log_entry_delete_keeps_the_ledger';

COMMIT;
