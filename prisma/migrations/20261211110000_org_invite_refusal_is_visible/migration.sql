-- #3490: the ORG invite's refused redemption must be VISIBLE too.
--
-- The twin of #3464's `TenantInvite` columns, for the identical defect:
-- `redeemOrgInvite` claims `acceptedAt` before it checks the signed-in
-- address, so a mismatch leaves the invite BURNT and reading as accepted —
-- and `listPendingOrgInvites` filtered `acceptedAt IS NULL`, so the row left
-- the members page altogether.
--
-- Additive and nullable: the previous image ignores both columns, so no
-- inverse script is needed (deploy/rollback/README.md — a plain additive
-- migration needs none). NULL means "never refused", the correct reading for
-- every row that predates this.
ALTER TABLE "OrgInvite" ADD COLUMN "refusedAt" TIMESTAMP(3);
ALTER TABLE "OrgInvite" ADD COLUMN "refusedReason" TEXT;

-- The audit action for it. ADD VALUE rather than a type rewrite, which this
-- enum's own docblock records as the house decision ("Postgres enum extension
-- (ALTER TYPE ADD VALUE) is forward-compatible"). No inverse script: the
-- previous image never WRITES this value, and the rollback exposure — an old
-- client reading a row whose action its enum lacks — is the same exposure
-- every value ever added here carries, accepted by that same sentence.
ALTER TYPE "OrgAuditAction" ADD VALUE IF NOT EXISTS 'ORG_INVITE_REFUSED';
