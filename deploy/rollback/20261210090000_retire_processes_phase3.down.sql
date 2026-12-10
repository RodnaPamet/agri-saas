-- ═══════════════════════════════════════════════════════════════════════
-- ROLLBACK — undo `20261210090000_retire_processes_phase3`
-- ═══════════════════════════════════════════════════════════════════════
--
-- WHY THIS FILE EXISTS
--
-- Pinning Watchtower to the previous image does NOT undo a migration.
-- `prisma migrate deploy` runs from `scripts/entrypoint.sh`, so shipping an
-- image is what applies one — and the image BEFORE #3470's phase 3 carries a
-- Prisma client whose `ModuleKey` enum has nine values and whose DMMF
-- declares seven tables this migration dropped.
--
-- The practical consequence is narrower than it looks, and worth stating
-- precisely rather than alarmingly: nothing in that image READS those seven
-- tables (phase 2 deleted every reader a release earlier), so an image-only
-- rollback does not break the product the way the GRC teardown's would have.
-- What it does break is `ModuleKey`: `MODULE_LABELS` and `MODULE_MIN_PLAN` are
-- typed `Record<ModuleKey, …>` and the previous image's client enumerates nine
-- keys, so the module-settings screen and the entitlement lookup would be
-- reading a column whose type no longer admits two of them.
--
-- Prisma has no down-migrations, so this is deliberately NOT a migration
-- directory. It is a psql script an operator runs by hand.
--
-- ── WHAT THIS RESTORES, AND WHAT IT DOES NOT ─────────────────────────
--
-- RESTORES: the SHAPE — five enums, two `ModuleKey` values, seven tables with
-- their indexes and foreign keys. Generated mechanically by
-- `prisma migrate diff` in the reverse direction against the pre-#3470 schema,
-- so it is an exact inverse of the DDL rather than a hand-transcription.
--
-- DOES NOT RESTORE, and all three are deliberate:
--
--   1. ROW DATA. Dropped tables cannot be un-dropped with their contents.
--      Acceptable only because all seven held ZERO rows in production when
--      this shipped (measured 2026-12-09 — the figures are in the forward
--      migration's header). On a database where that was not true, this
--      script is NOT a sufficient rollback and you want the snapshot.
--
--   2. WHICH FARMS HAD THE TWO MODULES ENABLED. The forward migration
--      stripped 'AUTOMATION' and 'PROCESSES' out of
--      `TenantModuleSettings.enabledModules` before the enum rewrite,
--      because the type cast fails on a row that still carries one. Zero
--      rows existed, so zero were changed — but the strip is irreversible by
--      construction and this script does not pretend otherwise.
--
--   3. ROW-LEVEL SECURITY on the recreated tables. The forward migration
--      dropped the tables and their policies together; this script recreates
--      them BARE. `FORCE ROW LEVEL SECURITY` and the
--      `tenant_isolation` / `superuser_bypass` pair do NOT come back, so
--      `tests/guardrails/rls-coverage.test.ts` will fail against a
--      rolled-back database. That is the correct signal and not a bug here:
--      the tables are empty and the previous image contains no code that
--      reads them, so there is nothing to isolate — but a database must not
--      be LEFT in this state. Roll forward again once the reason for the
--      rollback is resolved.
--
-- ONE TRANSACTION, and it deletes its own `_prisma_migrations` row — the
-- convention in deploy/rollback/README.md. That deletion is load-bearing:
-- `migrate deploy` decides what to run from that table, so leaving the row
-- makes a later roll-forward SKIP this migration and put new code on an old
-- schema, which is the same outage in the opposite direction.

BEGIN;

-- CreateEnum
CREATE TYPE "AutomationRuleStatus" AS ENUM ('DRAFT', 'ENABLED', 'DISABLED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "AutomationExecutionStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "AutomationActionType" AS ENUM ('NOTIFY_USER', 'CREATE_TASK', 'UPDATE_STATUS', 'WEBHOOK', 'INVOKE_SUBFLOW');

-- CreateEnum
CREATE TYPE "ProcessMapStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "ProcessCanvasMode" AS ENUM ('DOCUMENT', 'AUTOMATION');

-- AlterEnum — restore the two ModuleKey values.
--
-- The generator warns that adding more than one value to an enum in one
-- migration is impossible on PostgreSQL 11 and earlier. This stack runs 16
-- (deploy/postgres/Dockerfile), where it is fine, and the whole script is one
-- transaction — which Postgres allows for ADD VALUE since 12.
--
-- It restores the VALUES, not which farms had those modules enabled: the
-- forward migration stripped them from `TenantModuleSettings.enabledModules`
-- before the type rewrite, because the cast fails on a row that still carries
-- one. That strip is the one effect of this migration that cannot be undone.
ALTER TYPE "ModuleKey" ADD VALUE 'AUTOMATION';
ALTER TYPE "ModuleKey" ADD VALUE 'PROCESSES';

-- CreateTable
CREATE TABLE "AutomationRule" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "triggerEvent" TEXT NOT NULL,
    "triggerFilterJson" JSONB,
    "actionType" "AutomationActionType" NOT NULL,
    "actionConfigJson" JSONB NOT NULL,
    "status" "AutomationRuleStatus" NOT NULL DEFAULT 'DRAFT',
    "priority" INTEGER NOT NULL DEFAULT 0,
    "executionCount" INTEGER NOT NULL DEFAULT 0,
    "lastTriggeredAt" TIMESTAMP(3),
    "slaWindowMinutes" INTEGER,
    "slaReminderMinutes" INTEGER,
    "slaBreachActionType" "AutomationActionType",
    "slaBreachConfigJson" JSONB,
    "nextRuleId" TEXT,
    "nextRuleDelay" INTEGER,
    "elseRuleId" TEXT,
    "scheduleConfigJson" JSONB,
    "subFlowGroupId" TEXT,
    "createdByUserId" TEXT,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "AutomationRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutomationExecution" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "triggerEvent" TEXT NOT NULL,
    "triggerPayloadJson" JSONB NOT NULL,
    "status" "AutomationExecutionStatus" NOT NULL DEFAULT 'PENDING',
    "outcomeJson" JSONB,
    "errorMessage" TEXT,
    "errorStack" TEXT,
    "durationMs" INTEGER,
    "jobRunId" TEXT,
    "triggeredBy" TEXT NOT NULL DEFAULT 'event',
    "idempotencyKey" TEXT,
    "parentExecutionId" TEXT,
    "slaBreachedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationExecution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessMap" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" "ProcessMapStatus" NOT NULL DEFAULT 'DRAFT',
    "canvasMode" "ProcessCanvasMode" NOT NULL DEFAULT 'DOCUMENT',
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deletedAt" TIMESTAMP(3),
    "deletedByUserId" TEXT,

    CONSTRAINT "ProcessMap_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessMapSnapshot" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "processMapId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "graphJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" TEXT NOT NULL,

    CONSTRAINT "ProcessMapSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessNode" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "processMapId" TEXT NOT NULL,
    "nodeKey" TEXT NOT NULL,
    "nodeType" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "subtitle" TEXT,
    "posX" DOUBLE PRECISION NOT NULL,
    "posY" DOUBLE PRECISION NOT NULL,
    "parentNodeKey" TEXT,
    "dataJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProcessNode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessEdge" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "processMapId" TEXT NOT NULL,
    "edgeKey" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "targetKey" TEXT NOT NULL,
    "edgeKind" TEXT NOT NULL DEFAULT 'flow',
    "labelOverride" TEXT,
    "dataJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProcessEdge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProcessEdgePractice" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "processMapId" TEXT NOT NULL,
    "edgeId" TEXT NOT NULL,
    "practiceKey" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "dataJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProcessEdgePractice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_idx" ON "AutomationRule"("tenantId");

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_status_idx" ON "AutomationRule"("tenantId", "status");

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_triggerEvent_idx" ON "AutomationRule"("tenantId", "triggerEvent");

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_deletedAt_idx" ON "AutomationRule"("tenantId", "deletedAt");

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_triggerEvent_status_idx" ON "AutomationRule"("tenantId", "triggerEvent", "status");

-- CreateIndex
CREATE INDEX "AutomationRule_nextRuleId_idx" ON "AutomationRule"("nextRuleId");

-- CreateIndex
CREATE INDEX "AutomationRule_elseRuleId_idx" ON "AutomationRule"("elseRuleId");

-- CreateIndex
CREATE INDEX "AutomationRule_tenantId_subFlowGroupId_idx" ON "AutomationRule"("tenantId", "subFlowGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationRule_tenantId_name_key" ON "AutomationRule"("tenantId", "name");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_idx" ON "AutomationExecution"("tenantId");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_ruleId_idx" ON "AutomationExecution"("tenantId", "ruleId");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_status_idx" ON "AutomationExecution"("tenantId", "status");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_createdAt_idx" ON "AutomationExecution"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationExecution_ruleId_createdAt_idx" ON "AutomationExecution"("ruleId", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationExecution_triggerEvent_createdAt_idx" ON "AutomationExecution"("triggerEvent", "createdAt");

-- CreateIndex
CREATE INDEX "AutomationExecution_jobRunId_idx" ON "AutomationExecution"("jobRunId");

-- CreateIndex
CREATE INDEX "AutomationExecution_tenantId_parentExecutionId_idx" ON "AutomationExecution"("tenantId", "parentExecutionId");

-- CreateIndex
CREATE UNIQUE INDEX "AutomationExecution_tenantId_idempotencyKey_key" ON "AutomationExecution"("tenantId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "ProcessMap_tenantId_deletedAt_idx" ON "ProcessMap"("tenantId", "deletedAt");

-- CreateIndex
CREATE INDEX "ProcessMap_tenantId_updatedAt_idx" ON "ProcessMap"("tenantId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessMap_id_tenantId_key" ON "ProcessMap"("id", "tenantId");

-- CreateIndex
CREATE INDEX "ProcessMapSnapshot_tenantId_processMapId_version_idx" ON "ProcessMapSnapshot"("tenantId", "processMapId", "version");

-- CreateIndex
CREATE INDEX "ProcessMapSnapshot_tenantId_createdAt_idx" ON "ProcessMapSnapshot"("tenantId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessMapSnapshot_processMapId_version_key" ON "ProcessMapSnapshot"("processMapId", "version");

-- CreateIndex
CREATE INDEX "ProcessNode_tenantId_processMapId_idx" ON "ProcessNode"("tenantId", "processMapId");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessNode_processMapId_nodeKey_key" ON "ProcessNode"("processMapId", "nodeKey");

-- CreateIndex
CREATE INDEX "ProcessEdge_tenantId_processMapId_idx" ON "ProcessEdge"("tenantId", "processMapId");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessEdge_processMapId_edgeKey_key" ON "ProcessEdge"("processMapId", "edgeKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessEdge_id_tenantId_key" ON "ProcessEdge"("id", "tenantId");

-- CreateIndex
CREATE INDEX "ProcessEdgePractice_tenantId_processMapId_idx" ON "ProcessEdgePractice"("tenantId", "processMapId");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessEdgePractice_edgeId_practiceKey_key" ON "ProcessEdgePractice"("edgeId", "practiceKey");

-- AddForeignKey
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_nextRuleId_fkey" FOREIGN KEY ("nextRuleId") REFERENCES "AutomationRule"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_elseRuleId_fkey" FOREIGN KEY ("elseRuleId") REFERENCES "AutomationRule"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "AutomationRule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessMap" ADD CONSTRAINT "ProcessMap_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessMap" ADD CONSTRAINT "ProcessMap_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessMap" ADD CONSTRAINT "ProcessMap_deletedByUserId_fkey" FOREIGN KEY ("deletedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessMapSnapshot" ADD CONSTRAINT "ProcessMapSnapshot_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessMapSnapshot" ADD CONSTRAINT "ProcessMapSnapshot_processMapId_tenantId_fkey" FOREIGN KEY ("processMapId", "tenantId") REFERENCES "ProcessMap"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessMapSnapshot" ADD CONSTRAINT "ProcessMapSnapshot_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessNode" ADD CONSTRAINT "ProcessNode_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessNode" ADD CONSTRAINT "ProcessNode_processMapId_tenantId_fkey" FOREIGN KEY ("processMapId", "tenantId") REFERENCES "ProcessMap"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessEdge" ADD CONSTRAINT "ProcessEdge_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessEdge" ADD CONSTRAINT "ProcessEdge_processMapId_tenantId_fkey" FOREIGN KEY ("processMapId", "tenantId") REFERENCES "ProcessMap"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessEdgePractice" ADD CONSTRAINT "ProcessEdgePractice_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProcessEdgePractice" ADD CONSTRAINT "ProcessEdgePractice_edgeId_tenantId_fkey" FOREIGN KEY ("edgeId", "tenantId") REFERENCES "ProcessEdge"("id", "tenantId") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Let `migrate deploy` re-apply this migration on the way forward ────
DELETE FROM "_prisma_migrations"
WHERE "migration_name" = '20261210090000_retire_processes_phase3';

COMMIT;
