-- The `deletion-ledger` job reads recently deleted messages every minute (#4075).
CREATE INDEX "ExchangeMessage_deletedAt_idx" ON "ExchangeMessage"("deletedAt");
