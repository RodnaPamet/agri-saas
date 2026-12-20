-- ADR 0003 — the bottom-bar trial's per-person layout choice.
--
-- Additive: a new enum and a NULLABLE column. NULL means "never chose" and
-- renders Layout A, so a deploy changes nothing for anybody, and the previous
-- image ignores the column entirely — no inverse script is needed.

CREATE TYPE "NavTrialLayout" AS ENUM ('USAGE', 'HUBS');

ALTER TABLE "User" ADD COLUMN "navTrialLayout" "NavTrialLayout";
