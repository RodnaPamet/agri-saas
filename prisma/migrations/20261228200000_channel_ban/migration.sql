-- #3785: a moderator bans one person from one channel, and lifts the ban.
--
-- Additive: three enum VALUES, no table, column or policy. The ban itself is
-- `ChannelMembership.bannedAt`, which P9.1 shipped together with the insert
-- policy that enforces it; nothing wrote it until now.
--
-- `CHANNEL_BANNED` is a decision a moderator may take on a notice about a
-- channel post. `CHANNEL_BAN_LIFTED` is its reversal, a SECOND action row and
-- never an edit of the first, for `CONTENT_RESTORED`'s reasons (#2867), and it
-- gets its own chain verb for the same pairing argument: a history of bans
-- alone would show everybody as still banned.
--
-- Rollback: no inverse is needed. Rows written with these values stay, a ban
-- stays enforced by the insert policy, and an image older than this one cannot
-- show or lift them. See the pull request for how to undo.
ALTER TYPE "ModerationActionKind" ADD VALUE IF NOT EXISTS 'CHANNEL_BANNED';
ALTER TYPE "ModerationActionKind" ADD VALUE IF NOT EXISTS 'CHANNEL_BAN_LIFTED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'MODERATION_CHANNEL_BAN_LIFTED';
