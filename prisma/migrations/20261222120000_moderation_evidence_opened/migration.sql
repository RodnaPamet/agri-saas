-- #3758 part 1: a moderator opening the saved copy of a reported item is
-- recorded in the `moderation` chain of PlatformAuditLog. Additive: the
-- previous image never writes this value, so no inverse is needed.
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'MODERATION_EVIDENCE_OPENED';
