-- Additive: the previous image ignores both columns.
ALTER TABLE "UserSession" ADD COLUMN "ssoTenantId" TEXT;
ALTER TABLE "TenantIdentityProvider" ADD COLUMN "verifiedDomains" TEXT[] DEFAULT ARRAY[]::TEXT[];
