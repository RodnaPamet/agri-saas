-- #3858 — a moderator slowed, closed or reopened a channel.
--
-- Additive: a new enum VALUE, which the previous image never writes, so no
-- inverse script is needed (deploy/rollback/README.md).
ALTER TYPE "PlatformAuditAction" ADD VALUE 'CHANNEL_SETTINGS_CHANGED';
