-- ═══════════════════════════════════════════════════════════════════════
-- #3484 — drop the access-review campaign storage
-- ═══════════════════════════════════════════════════════════════════════
--
-- Owner ruling 2026-12-10: "Retire it — nobody uses it", answered on the
-- measure-then-remove option with the row counts in the question.
--
-- ── MEASURED ON agrent_production BEFORE WRITING THIS ─────────────────
--
--   AccessReview                                   0
--   AccessReviewDecision                           0
--   AuditLog rows with a review_decision_* verb    0
--   AuditLog rows carrying accessReviewId          0
--   AuditLog rows in the `access` category         0
--   NotificationOutbox ACCESS_REVIEW_* rows        0
--
-- No campaign was ever created. The surface was complete — RLS-covered,
-- audited, documented in the spec, swept by two daily jobs — and
-- unreachable: no sidebar section named the page, so the only way in was
-- typing the URL (found by #3483).
--
-- ── NOTHING ELSE LOSES A COLUMN ───────────────────────────────────────
--
-- `AccessReview.evidenceFileRecordId` pointed AT a `FileRecord`, so the
-- FK and the `AccessReviewEvidence` relation go and the evidence library
-- is untouched. Same for `TenantMembership`: the decision row referenced
-- a membership, never the reverse. So this migration drops two tables,
-- their twelve foreign keys and three enums, and alters no surviving
-- table at all — which is why there is no data statement here and no
-- enum rewrite, unlike #3470's phase 3.
--
-- The inverse script restores the SHAPE. With both tables empty there are
-- no rows to lose, and `deploy/rollback/` carries the same three caveats
-- its sibling does.

-- DropForeignKey
ALTER TABLE "AccessReview" DROP CONSTRAINT "AccessReview_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReview" DROP CONSTRAINT "AccessReview_reviewerUserId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReview" DROP CONSTRAINT "AccessReview_createdByUserId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReview" DROP CONSTRAINT "AccessReview_closedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReview" DROP CONSTRAINT "AccessReview_deletedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReview" DROP CONSTRAINT "AccessReview_evidenceFileRecordId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReviewDecision" DROP CONSTRAINT "AccessReviewDecision_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReviewDecision" DROP CONSTRAINT "AccessReviewDecision_accessReviewId_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReviewDecision" DROP CONSTRAINT "AccessReviewDecision_membershipId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReviewDecision" DROP CONSTRAINT "AccessReviewDecision_subjectUserId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReviewDecision" DROP CONSTRAINT "AccessReviewDecision_decidedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "AccessReviewDecision" DROP CONSTRAINT "AccessReviewDecision_executedByUserId_fkey";

-- DropTable
DROP TABLE "AccessReview";

-- DropTable
DROP TABLE "AccessReviewDecision";

-- DropEnum
DROP TYPE "AccessReviewScope";

-- DropEnum
DROP TYPE "AccessReviewStatus";

-- DropEnum
DROP TYPE "AccessReviewDecisionType";

