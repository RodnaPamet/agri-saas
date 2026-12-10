-- ═══════════════════════════════════════════════════════════════════════
-- #3470 phase 3 — drop the «Процеси» storage
-- ═══════════════════════════════════════════════════════════════════════
--
-- Phase 1 took the page, phase 2 the API and the rule engine. This drops
-- the seven tables they used, the five enums only those tables declared,
-- and the two `ModuleKey` values whose surfaces no longer exist.
--
-- Owner ruling 2026-12-09, asked with the row counts in the question:
-- "Drop them now, with the inverse script."
--
-- ── MEASURED ON agrent_production IMMEDIATELY BEFORE WRITING THIS ──────
--
--   AutomationRule         0        ProcessNode           0
--   AutomationExecution    0        ProcessEdge           0
--   ProcessMap             0        ProcessEdgePractice   0
--   ProcessMapSnapshot     0
--   TenantModuleSettings   0 rows in total, so 0 carrying either value
--
-- Every one of the seven is empty, which is the only reason this is a
-- drop rather than an archive. If you are reading this on a database
-- where that was not true, the inverse script restores the SHAPE and not
-- the ROWS — you want the snapshot (docs/backup-restore.md).
--
-- ── THE ENUM REWRITE IS THE DANGEROUS HALF ────────────────────────────
--
-- `TenantModuleSettings.enabledModules` is `ModuleKey[]`, and dropping an
-- enum value is a TYPE REWRITE rather than a column drop:
--
--     ALTER TABLE … ALTER COLUMN "enabledModules"
--       TYPE "ModuleKey_new"[] USING ("enabledModules"::text::"ModuleKey_new"[])
--
-- That cast FAILS, aborting the whole migration, if any row still holds
-- 'AUTOMATION' or 'PROCESSES'. Production holds no settings rows at all
-- today, but a farm saving a restricted module list between this
-- measurement and the deploy would write one — so the two values are
-- stripped from every row FIRST. `array_remove` is a no-op on a row that
-- does not carry them and on an empty table, so this is safe to re-run
-- and costs nothing in the expected case.
--
-- It is also the one statement whose effect the inverse cannot undo: it
-- restores the enum VALUES, not which farms had those modules enabled.
-- That is recorded rather than hidden, and it is why the strip is a
-- separate, commented statement instead of being folded into the cast.
--
-- ── WHAT IS NOT HERE ──────────────────────────────────────────────────
--
-- `automation.prisma` still exists and still holds eleven live models —
-- Notification and its outbox/settings family, PushSubscription,
-- PersonPushDeferral, the four `Integration*` models, ReminderHistory and
-- GoogleOAuthState. The drop is per-MODEL, not per-file; deleting the
-- file would take the notification and integration stacks with it.

-- ── Strip the two values from any live row BEFORE the type rewrite ─────
UPDATE "TenantModuleSettings"
SET "enabledModules" = array_remove(array_remove("enabledModules", 'AUTOMATION'), 'PROCESSES')
WHERE 'AUTOMATION' = ANY("enabledModules") OR 'PROCESSES' = ANY("enabledModules");

-- AlterEnum
BEGIN;
CREATE TYPE "ModuleKey_new" AS ENUM ('JOURNAL', 'INVENTORY', 'PLANNING', 'CERTIFICATION', 'AI', 'GRAIN', 'EXCHANGE');
ALTER TABLE "TenantModuleSettings" ALTER COLUMN "enabledModules" TYPE "ModuleKey_new"[] USING ("enabledModules"::text::"ModuleKey_new"[]);
ALTER TYPE "ModuleKey" RENAME TO "ModuleKey_old";
ALTER TYPE "ModuleKey_new" RENAME TO "ModuleKey";
DROP TYPE "ModuleKey_old";
COMMIT;

-- DropForeignKey
ALTER TABLE "AutomationRule" DROP CONSTRAINT "AutomationRule_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "AutomationRule" DROP CONSTRAINT "AutomationRule_nextRuleId_fkey";

-- DropForeignKey
ALTER TABLE "AutomationRule" DROP CONSTRAINT "AutomationRule_elseRuleId_fkey";

-- DropForeignKey
ALTER TABLE "AutomationExecution" DROP CONSTRAINT "AutomationExecution_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "AutomationExecution" DROP CONSTRAINT "AutomationExecution_ruleId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessMap" DROP CONSTRAINT "ProcessMap_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessMap" DROP CONSTRAINT "ProcessMap_createdByUserId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessMap" DROP CONSTRAINT "ProcessMap_deletedByUserId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessMapSnapshot" DROP CONSTRAINT "ProcessMapSnapshot_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessMapSnapshot" DROP CONSTRAINT "ProcessMapSnapshot_processMapId_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessMapSnapshot" DROP CONSTRAINT "ProcessMapSnapshot_createdByUserId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessNode" DROP CONSTRAINT "ProcessNode_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessNode" DROP CONSTRAINT "ProcessNode_processMapId_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessEdge" DROP CONSTRAINT "ProcessEdge_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessEdge" DROP CONSTRAINT "ProcessEdge_processMapId_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessEdgePractice" DROP CONSTRAINT "ProcessEdgePractice_tenantId_fkey";

-- DropForeignKey
ALTER TABLE "ProcessEdgePractice" DROP CONSTRAINT "ProcessEdgePractice_edgeId_tenantId_fkey";

-- DropTable
DROP TABLE "AutomationRule";

-- DropTable
DROP TABLE "AutomationExecution";

-- DropTable
DROP TABLE "ProcessMap";

-- DropTable
DROP TABLE "ProcessMapSnapshot";

-- DropTable
DROP TABLE "ProcessNode";

-- DropTable
DROP TABLE "ProcessEdge";

-- DropTable
DROP TABLE "ProcessEdgePractice";

-- DropEnum
DROP TYPE "AutomationRuleStatus";

-- DropEnum
DROP TYPE "AutomationExecutionStatus";

-- DropEnum
DROP TYPE "AutomationActionType";

-- DropEnum
DROP TYPE "ProcessMapStatus";

-- DropEnum
DROP TYPE "ProcessCanvasMode";

