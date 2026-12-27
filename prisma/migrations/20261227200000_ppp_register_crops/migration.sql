-- The crops an authorised use is for, in our own words, and whether the register's
-- own filter was asked for them (#4037). Additive; no register is imported yet.
ALTER TABLE "PppRegisterEntry" ADD COLUMN "crops" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "PppRegisterImport" ADD COLUMN "cropsKnown" BOOLEAN NOT NULL DEFAULT false;
