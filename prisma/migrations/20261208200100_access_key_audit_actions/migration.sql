-- #3463: platform-audit actions for access keys. Additive.
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'ACCESS_KEYS_GENERATED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'ACCESS_KEY_REVOKED';
