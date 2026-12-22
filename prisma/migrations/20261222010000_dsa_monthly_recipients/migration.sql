-- DSA Art 24(3) (#3703): one row per closed calendar month holding the count
-- of distinct active signed-in accounts (ADR 0002 OD37). Additive: the
-- previous image never reads it, so no rollback inverse is required
-- (deploy/rollback/README.md). A count only, so no person data. Bypass-only
-- RLS, the NoticeScore shape: the job writes it and the platform console reads
-- it, both privileged, and `app_user` sees nothing.

CREATE TABLE "DsaMonthlyRecipients" (
    "month"            TEXT NOT NULL,
    "activeRecipients" INTEGER NOT NULL,
    "computedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DsaMonthlyRecipients_pkey" PRIMARY KEY ("month")
);

ALTER TABLE "DsaMonthlyRecipients" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DsaMonthlyRecipients" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "DsaMonthlyRecipients"
    USING (current_setting('role') != 'app_user');
