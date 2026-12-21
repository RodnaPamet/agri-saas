-- OD33 (owner ruling 2026-12-21): minimum age 18, declared at sign-up.
--
-- Additive and nullable, with NO backfill: a NULL means "this person has not
-- declared", which is the truth for every account that exists today. Filling it
-- from "createdAt" would file a declaration nobody made — the reason
-- "acceptedTermsAt" carries no default either.
ALTER TABLE "User" ADD COLUMN "ageConfirmedAt" TIMESTAMP(3);
