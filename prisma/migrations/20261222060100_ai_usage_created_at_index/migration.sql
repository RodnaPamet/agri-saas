-- Backs the monthly AI token SUM across every farm (deployment ceiling and
-- `/api/readyz`), which has no tenantId to lead an index with. Additive.
CREATE INDEX "AiUsageEvent_createdAt_idx" ON "AiUsageEvent"("createdAt");
