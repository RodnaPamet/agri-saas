-- What has been noted for the record of deletions kept outside the database
-- (#3762, OD69), so that a restore can apply them again. Opaque ids, the kind
-- and times only.
--
-- Bypass-only: written and read by the `deletion-ledger` job. No request
-- touches it, and a session that could write it could make a restore delete
-- somebody.
CREATE TABLE "DeletionLedgerEntry" (
    "id"          TEXT NOT NULL,
    "kind"        TEXT NOT NULL,
    "subjectId"   TEXT NOT NULL,
    "at"          TIMESTAMP(3) NOT NULL,
    "requestedAt" TIMESTAMP(3),
    "sentAt"      TIMESTAMP(3),
    "attempts"    INTEGER NOT NULL DEFAULT 0,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeletionLedgerEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeletionLedgerEntry_kind_subjectId_at_key" ON "DeletionLedgerEntry"("kind", "subjectId", "at");
CREATE INDEX "DeletionLedgerEntry_subjectId_at_idx" ON "DeletionLedgerEntry"("subjectId", "at");
CREATE INDEX "DeletionLedgerEntry_sentAt_attempts_createdAt_idx" ON "DeletionLedgerEntry"("sentAt", "attempts", "createdAt");

ALTER TABLE "DeletionLedgerEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DeletionLedgerEntry" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "DeletionLedgerEntry"
    USING (current_setting('role') != 'app_user');

-- The job reads recent retractions every minute.
CREATE INDEX "DirectMessage_deletedAt_idx" ON "DirectMessage"("deletedAt");
CREATE INDEX "ChannelPost_deletedAt_idx" ON "ChannelPost"("deletedAt");
