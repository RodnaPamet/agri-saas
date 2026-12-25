-- One person's day of dictation is summed over all their farms before every
-- recording is accepted; the existing indexes lead with the farm or the time.
CREATE INDEX "AiUsageEvent_userId_createdAt_idx" ON "AiUsageEvent"("userId", "createdAt");
