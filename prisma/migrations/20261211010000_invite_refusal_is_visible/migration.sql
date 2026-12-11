-- #3464: a refused redemption must be VISIBLE, not silent.
--
-- `redeemInvite` claims `acceptedAt` before it checks the signed-in address,
-- so a mismatch leaves the invite BURNT and reading as accepted — and
-- `listPendingInvites` filters `acceptedAt IS NULL`, so the row left the admin
-- screen altogether. The inviter saw no pending invite and no new member.
--
-- Additive and nullable, so the previous image ignores both columns and no
-- inverse script is needed (deploy/rollback/README.md: a plain additive
-- migration needs none). NULL means "never refused", which is the correct
-- reading for every row that predates this.
ALTER TABLE "TenantInvite" ADD COLUMN "refusedAt" TIMESTAMP(3);
ALTER TABLE "TenantInvite" ADD COLUMN "refusedReason" TEXT;
