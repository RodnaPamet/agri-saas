-- ЗЗР чл. 87, ал. 2, т. 2 (#4110): a certificate got after a course is valid
-- for ten years. Its last day, so it can be renewed in time; NULL for one
-- without a term, and for one nobody has filled in. Additive.
ALTER TABLE "TenantMembership" ADD COLUMN "applicatorCertUntil" TIMESTAMP(3);
