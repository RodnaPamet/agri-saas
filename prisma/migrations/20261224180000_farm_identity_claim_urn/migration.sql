-- #3862 / OD76 — a farm is verified by its ЕИК or by its УРН.
--
-- Additive, so the previous image keeps working on this schema: it writes a
-- claim without `kind` and gets EIK, which is what every row it knows is, and
-- it never names `documentSeen`.
--
-- The partial unique index `FarmIdentityClaim_eikHash_verified_key` needs no
-- twin. The hash of a УРН is made under its own key, so in the one column it
-- already refuses a second VERIFIED claim on either kind of number. Row-level
-- security is per table and covers the new columns.

-- CreateEnum
CREATE TYPE "FarmIdentityNumberKind" AS ENUM ('EIK', 'URN');

-- CreateEnum
CREATE TYPE "FarmIdentityDocumentKind" AS ENUM ('DFZ_DOCUMENT', 'REGISTRATION_CARD', 'OTHER_OFFICIAL_DOCUMENT');

-- AlterTable
ALTER TABLE "FarmIdentityClaim"
    ADD COLUMN "kind" "FarmIdentityNumberKind" NOT NULL DEFAULT 'EIK',
    ADD COLUMN "documentSeen" "FarmIdentityDocumentKind";
