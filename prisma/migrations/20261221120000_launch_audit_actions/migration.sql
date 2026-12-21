-- P11.8 (#1202): platform-audit actions for the national launch and its
-- automatic rollback, in the `launch` scope. Additive.
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'LAUNCH_OPENED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'LAUNCH_ROLLED_BACK';
