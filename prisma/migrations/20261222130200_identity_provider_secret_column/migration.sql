-- The OIDC client secret of a farm's identity provider, encrypted, in a column
-- of its own. It used to sit in "configJson" as plaintext. Additive: a row
-- saved before this keeps working from "configJson" and moves here the next
-- time its provider is saved, and the previous image ignores the column.
ALTER TABLE "TenantIdentityProvider" ADD COLUMN "secretEncrypted" TEXT;
