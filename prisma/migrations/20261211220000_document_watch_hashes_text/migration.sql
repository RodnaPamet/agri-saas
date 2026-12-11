-- #3500: an HTML page's BYTES are not watchable, so record what a hash covers.
--
-- `naas.government.bg` emits a per-request CSRF token: three fetches seconds
-- apart produced three byte-hashes and ONE text-hash. Five cited pages
-- re-flagged as revised every day for 23 days; the fourteen PDFs flagged zero
-- times.
--
-- Additive and defaulted, so the previous image ignores both columns and no
-- inverse script is needed (deploy/rollback/README.md).
--
-- `hashBasis` DEFAULTS TO 'bytes' on purpose: every existing row was hashed
-- over bytes, so the default states the truth about what is already stored
-- rather than a convenient value. The job re-baselines a row whose basis
-- differs from what it now computes, which is what stops the first run after
-- this migration reporting all nineteen documents as changed.
ALTER TABLE "SourceDocumentWatch" ADD COLUMN "hashBasis" TEXT NOT NULL DEFAULT 'bytes';
ALTER TABLE "SourceDocumentWatch" ADD COLUMN "changeCount" INTEGER NOT NULL DEFAULT 0;

-- The five standing flags are byte-hash false alarms with a named cause, so
-- they are cleared rather than left for a human to re-triage. Scoped to rows
-- that will be re-baselined anyway (basis 'bytes' AND an HTML page), so a
-- genuine PDF revision flag is untouched.
--
-- `changeCount` is NOT back-filled: the count of past false alarms is not a
-- change history worth keeping, and writing one would make the counter's first
-- real reading a lie.
UPDATE "SourceDocumentWatch"
SET "changedAt" = NULL, "changedSha256" = NULL, "changedBytes" = NULL
WHERE "changedAt" IS NOT NULL
  AND "hashBasis" = 'bytes'
  AND "contentType" ILIKE '%html%';
