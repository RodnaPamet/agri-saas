-- ═══════════════════════════════════════════════════════════════════════
-- ROLLBACK — undo `20261210200000_retire_access_reviews`
-- ═══════════════════════════════════════════════════════════════════════
--
-- WHY THIS FILE EXISTS
--
-- `prisma migrate deploy` runs from `scripts/entrypoint.sh`, so shipping an
-- image is what applies a migration. The image BEFORE #3484 carries a Prisma
-- client whose DMMF declares `AccessReview` and `AccessReviewDecision`, and
-- whose `/access-reviews` routes query them — so pinning Watchtower back
-- without this script leaves those six routes throwing on every call.
--
-- Narrower than it sounds, and worth stating precisely: the previous image's
-- OTHER surfaces are unaffected, because this migration alters no surviving
-- table. `AccessReview.evidenceFileRecordId` pointed AT `FileRecord`, and
-- `AccessReviewDecision.membershipId` AT `TenantMembership` — never the
-- reverse — so the evidence library and the membership tables lose nothing.
--
-- Prisma has no down-migrations, so this is deliberately NOT a migration
-- directory. It is a psql script an operator runs by hand.
--
-- ── WHAT THIS RESTORES, AND WHAT IT DOES NOT ─────────────────────────
--
-- RESTORES: the SHAPE — three enums, two tables, their indexes and their
-- twelve foreign keys. Generated mechanically by `prisma migrate diff` in the
-- reverse direction against the pre-#3484 schema, so it is an exact inverse of
-- the DDL rather than a hand-transcription of it.
--
-- DOES NOT RESTORE, and both are deliberate:
--
--   1. ROW DATA. Dropped tables cannot be un-dropped with their contents.
--      Acceptable only because both held ZERO rows in production when this
--      shipped (measured 2026-12-10 — the figures are in the forward
--      migration's header). On a database where that was not true, this
--      script is NOT a sufficient rollback and you want the snapshot
--      (docs/backup-restore.md).
--
--   2. ROW-LEVEL SECURITY. Both tables were Class-A tenant-scoped and carried
--      `tenant_isolation` + `tenant_isolation_insert` + `superuser_bypass`
--      with `FORCE ROW LEVEL SECURITY`; the forward migration dropped the
--      tables and their policies together, and this script recreates them
--      BARE. `tests/guardrails/rls-coverage.test.ts` will fail against a
--      rolled-back database, which is the correct signal rather than a bug
--      here: the tables are empty and the previous image's queries run as the
--      app role, so a rolled-back deployment must not be LEFT in this state.
--      Roll forward once the reason for the rollback is resolved.
--
-- ONE TRANSACTION, and it deletes its own `_prisma_migrations` row — the
-- convention in deploy/rollback/README.md. That deletion is load-bearing:
-- leaving the row makes a later roll-forward SKIP this migration and put new
-- code on an old schema, the same outage in the opposite direction.

BEGIN;

-- CreateEnum
CREATE TYPE "AccessReviewScope" AS ENUM ('ALL_USERS', 'ADMIN_ONLY', 'CUSTOM');

-- CreateEnum
CREATE TYPE "AccessReviewStatus" AS ENUM ('OPEN', 'IN_REVIEW', 'CLOSED');

-- CreateEnum
CREATE TYPE "AccessReviewDecisionType" AS ENUM ('CONFIRM', 'REVOKE', 'MODIFY');

-- CreateTable
CREATE TABLE "AccessReview" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "scope" "AccessReviewScope" NOT NULL DEFAULT 'ALL_USERS',
    "periodStartAt" TIMESTAMP(3),
    "periodEndAt" TIMESTAMP(3),
    "reviewerUserId" TEXT NOT NULL,
    "status" "AccessReviewStatus" NOT NULL DEFAULT 'OPEN',
    "dueAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "closedByUserId" TEXT,
    "evidenceFileRecordId" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedByUserId" TEXT,

    CONSTRAINT "AccessReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccessReviewDecision" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "accessReviewId" TEXT NOT NULL,
    "membershipId" TEXT,
    "subjectUserId" TEXT NOT NULL,
    "snapshotRole" "Role" NOT NULL,
    "snapshotCustomRoleId" TEXT,
    "snapshotMembershipStatus" "MembershipStatus" NOT NULL,
    "snapshotAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decision" "AccessReviewDecisionType",
    "decidedAt" TIMESTAMP(3),
    "decidedByUserId" TEXT,
    "notes" TEXT,
    "modifiedToRole" "Role",
    "modifiedToCustomRoleId" TEXT,
    "executedAt" TIMESTAMP(3),
    "executedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccessReviewDecision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AccessReview_tenantId_status_idx" ON "AccessReview"("tenantId", "status");

-- CreateIndex
CREATE INDEX "AccessReview_tenantId_reviewerUserId_status_idx" ON "AccessReview"("tenantId", "reviewerUserId", "status");

-- CreateIndex
CREATE INDEX "AccessReview_tenantId_dueAt_idx" ON "AccessReview"("tenantId", "dueAt");

-- CreateIndex
CREATE INDEX "AccessReview_tenantId_deletedAt_idx" ON "AccessReview"("tenantId", "deletedAt");

-- CreateIndex
CREATE INDEX "AccessReview_tenantId_createdAt_idx" ON "AccessReview"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AccessReview_id_tenantId_key" ON "AccessReview"("id", "tenantId");

-- CreateIndex
CREATE INDEX "AccessReviewDecision_tenantId_accessReviewId_idx" ON "AccessReviewDecision"("tenantId", "accessReviewId");

-- CreateIndex
CREATE INDEX "AccessReviewDecision_tenantId_accessReviewId_decision_idx" ON "AccessReviewDecision"("tenantId", "accessReviewId", "decision");

-- CreateIndex
CREATE INDEX "AccessReviewDecision_tenantId_subjectUserId_idx" ON "AccessReviewDecision"("tenantId", "subjectUserId");

-- CreateIndex
CREATE INDEX "AccessReviewDecision_tenantId_membershipId_idx" ON "AccessReviewDecision"("tenantId", "membershipId");

-- CreateIndex
CREATE UNIQUE INDEX "AccessReviewDecision_accessReviewId_subjectUserId_key" ON "AccessReviewDecision"("accessReviewId", "subjectUserId");

-- AddForeignKey
ALTER TABLE "AccessReview" ADD CONSTRAINT "AccessReview_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReview" ADD CONSTRAINT "AccessReview_reviewerUserId_fkey" FOREIGN KEY ("reviewerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReview" ADD CONSTRAINT "AccessReview_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReview" ADD CONSTRAINT "AccessReview_closedByUserId_fkey" FOREIGN KEY ("closedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReview" ADD CONSTRAINT "AccessReview_deletedByUserId_fkey" FOREIGN KEY ("deletedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReview" ADD CONSTRAINT "AccessReview_evidenceFileRecordId_fkey" FOREIGN KEY ("evidenceFileRecordId") REFERENCES "FileRecord"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReviewDecision" ADD CONSTRAINT "AccessReviewDecision_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReviewDecision" ADD CONSTRAINT "AccessReviewDecision_accessReviewId_tenantId_fkey" FOREIGN KEY ("accessReviewId", "tenantId") REFERENCES "AccessReview"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReviewDecision" ADD CONSTRAINT "AccessReviewDecision_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "TenantMembership"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReviewDecision" ADD CONSTRAINT "AccessReviewDecision_subjectUserId_fkey" FOREIGN KEY ("subjectUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReviewDecision" ADD CONSTRAINT "AccessReviewDecision_decidedByUserId_fkey" FOREIGN KEY ("decidedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessReviewDecision" ADD CONSTRAINT "AccessReviewDecision_executedByUserId_fkey" FOREIGN KEY ("executedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Let `migrate deploy` re-apply this migration on the way forward ────
DELETE FROM "_prisma_migrations"
WHERE "migration_name" = '20261210200000_retire_access_reviews';

COMMIT;
