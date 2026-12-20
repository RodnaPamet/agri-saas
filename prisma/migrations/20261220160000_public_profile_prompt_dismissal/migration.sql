-- #2782 — the «Публикувайте стопанството си» prompt is shown to a farm ONCE.
-- Records when the farm declined it (wizard skip or dashboard «Не сега»).
--
-- Additive: one nullable column on an existing table. No rollback inverse is
-- required (see deploy/rollback/README.md); the previous image never reads it.
ALTER TABLE "TenantOnboarding" ADD COLUMN "publicProfilePromptDismissedAt" TIMESTAMP(3);
