-- The last Entra group-gate verdict for one membership: when the person's last
-- Microsoft sign-in (or a SCIM group push) matched none of the farm's mapped
-- groups. NULL = passed, or never checked. Additive; the previous image never
-- reads it.
ALTER TABLE "TenantMembership" ADD COLUMN "entraGateDeniedAt" TIMESTAMP(3);
