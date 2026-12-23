-- A suspended person's listings leave the marketplace (#3851, OD72).
--
-- Suspending an account locked the seller out and left every other listing of
-- theirs live, so buyers kept writing to somebody who could not answer.
--
-- A THIRD column rather than a reuse of `suppressedForDeletionAt` or
-- `removedByModerationAt`, for the reason both of those carry: a restore clears
-- exactly the rows its own column marks, so a shared one would bring back a
-- listing hidden for another cause.
--
-- Additive and nullable: the previous image ignores it, so no inverse script.
-- No index and no RLS change, as for its two siblings.
ALTER TABLE "ExchangeListing" ADD COLUMN "hiddenForSuspensionAt" TIMESTAMP(3);

-- Accounts already suspended when this ships. The ruling is about every
-- suspended person, and nothing else would hide theirs.
UPDATE "ExchangeListing" l
   SET "hiddenForSuspensionAt" = CURRENT_TIMESTAMP
  FROM "User" u
 WHERE u."id" = l."sellerUserId"
   AND u."suspendedAt" IS NOT NULL
   AND l."status" = 'ACTIVE';
