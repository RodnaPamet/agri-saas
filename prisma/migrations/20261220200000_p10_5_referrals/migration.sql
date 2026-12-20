-- P10.5 (#1201) — referrals. Two new tenantless tables, additive: the previous
-- image never reads them, so no rollback inverse is required
-- (deploy/rollback/README.md). `superuser_bypass` is the only policy on each,
-- the NoticeScore shape: every read and write runs on the privileged path in
-- `usecases/referrals.ts`, keyed on the caller's own id, and `app_user` sees
-- nothing.

CREATE TABLE "ReferralCode" (
    "id"        TEXT NOT NULL,
    "userId"    TEXT NOT NULL,
    "code"      TEXT NOT NULL,
    "openCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralCode_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ReferralCode_userId_key" ON "ReferralCode"("userId");
CREATE UNIQUE INDEX "ReferralCode_code_key" ON "ReferralCode"("code");

CREATE TABLE "ReferralAttribution" (
    "id"             TEXT NOT NULL,
    "referralCodeId" TEXT NOT NULL,
    "inviteeUserId"  TEXT NOT NULL,
    "farmTenantId"   TEXT,
    "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralAttribution_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ReferralAttribution_inviteeUserId_key" ON "ReferralAttribution"("inviteeUserId");
CREATE INDEX "ReferralAttribution_referralCodeId_idx" ON "ReferralAttribution"("referralCodeId");

ALTER TABLE "ReferralAttribution"
    ADD CONSTRAINT "ReferralAttribution_referralCodeId_fkey"
    FOREIGN KEY ("referralCodeId") REFERENCES "ReferralCode"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ReferralCode" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReferralCode" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "ReferralCode"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "ReferralAttribution" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReferralAttribution" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "ReferralAttribution"
    USING (current_setting('role') != 'app_user');

-- §1b (owner ruling 2026-12-20): a would-be farm owner's request to be
-- contacted about an access key. Tenantless, encrypted contact fields under
-- the global KEK, bypass-only like its siblings.
CREATE TABLE "ReferralLead" (
    "id"                 TEXT NOT NULL,
    "referralCodeId"     TEXT,
    "contactName"        TEXT NOT NULL,
    "contactPhone"       TEXT NOT NULL,
    "contactEmail"       TEXT,
    "consentAt"          TIMESTAMP(3) NOT NULL,
    "consentTextVersion" TEXT NOT NULL,
    "alertedAt"          TIMESTAMP(3),
    "contactedAt"        TIMESTAMP(3),
    "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralLead_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ReferralLead_referralCodeId_idx" ON "ReferralLead"("referralCodeId");
CREATE INDEX "ReferralLead_createdAt_idx" ON "ReferralLead"("createdAt");

ALTER TABLE "ReferralLead"
    ADD CONSTRAINT "ReferralLead_referralCodeId_fkey"
    FOREIGN KEY ("referralCodeId") REFERENCES "ReferralCode"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ReferralLead" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ReferralLead" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "ReferralLead"
    USING (current_setting('role') != 'app_user');
