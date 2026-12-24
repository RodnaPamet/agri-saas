-- A diary record that moved stock can be deleted.
--
-- Three foreign keys pointed at "LogEntry" and none of them survived its
-- deletion, so the first entry with a stock movement could not be deleted by
-- any route:
--
--   StockTransaction   ON DELETE SET NULL over ("logEntryId", "tenantId").
--                      That is an UPDATE of an append-only table, which its
--                      trigger refuses, and it would null the NOT NULL
--                      "tenantId" as well.
--   LotLink            RESTRICT, on a table whose rows can never be removed.
--   YieldRecord        the same composite SET NULL over a NOT NULL "tenantId".
--
-- The two ledgers lose the key and KEEP the column and its index. A ledger row
-- outlives the record that caused it: "logEntryId" is part of the entry hash,
-- so it can be neither cleared nor rewritten, and after a deletion it is the
-- history of which record moved the stock rather than a pointer to one. The
-- stock itself is returned by appended rows, in
-- src/app-layer/usecases/stock-consumption.ts, before the entry goes.
--
-- The immutability triggers are untouched, and nothing here writes a row.
--
-- ## The previous image is NOT safe on this schema
--
-- It never returned the stock: the keys refused the delete for it. With them
-- gone its delete succeeds and the stock stays deducted, with no error. That is
-- so for the seconds between this migration and the new image taking over, and
-- for as long as an image-only rollback lasts. Roll back the image together
-- with
--   deploy/rollback/20261224120000_log_entry_delete_keeps_the_ledger.down.sql
-- which puts both keys back.
ALTER TABLE "StockTransaction" DROP CONSTRAINT "StockTransaction_logEntryId_tenantId_fkey";
ALTER TABLE "LotLink" DROP CONSTRAINT "LotLink_logEntryId_tenantId_fkey";

-- "YieldRecord" is an ordinary table, so its key stays and only the action
-- changes: null the link and leave the farm alone. The column list needs
-- Postgres 15; Prisma cannot write it, and does not see it either, so the
-- schema's `onDelete: SetNull` agrees with this and produces no drift.
ALTER TABLE "YieldRecord" DROP CONSTRAINT "YieldRecord_logEntryId_tenantId_fkey";
ALTER TABLE "YieldRecord" ADD CONSTRAINT "YieldRecord_logEntryId_tenantId_fkey"
    FOREIGN KEY ("logEntryId", "tenantId") REFERENCES "LogEntry"("id", "tenantId")
    ON DELETE SET NULL ("logEntryId") ON UPDATE CASCADE;
