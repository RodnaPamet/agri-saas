-- P11.9 — the moderation COLUMNS of the channel tables, held in the database.
--
-- The P9.1 policies restrict ROWS, not COLUMNS. `channel_membership_update`
-- lets a member update their own row, and that row carries `bannedAt`;
-- `channel_membership_delete` lets them delete it, which lifts a ban outright.
-- `channel_post_update` lets an author update their own post, and that row
-- carries `removedByModerationAt`, `autoHiddenAt` and the card columns. P9.1
-- recorded each as "acceptable only because the usecase never routes them
-- through a user context" — a usecase is the layer a refactor removes.
--
-- A policy cannot compare OLD and NEW, so this is a BEFORE trigger.
--
-- ## Who it refuses, and why `current_setting('role')`
--
-- The same predicate as every `superuser_bypass` policy: a session that ran
-- `SET LOCAL ROLE app_user` (`runInUserContext` / `runInTenantContext`) has
-- `role` = 'app_user'; a privileged write (the moderation console, the
-- channel-cards job, joinChannel / leaveChannel, `runWithoutRls`) does not.
--
-- The function is deliberately NOT `SECURITY DEFINER`. CLAUDE.md P8.2: inside
-- a definer function `current_user` changes and the `role` GUC does not — so
-- the GUC is still the caller's either way, but a plain function keeps the
-- check readable as "the caller's role" with nothing else carrying it.
--
-- Additive: no column, table or type is dropped or renamed, so the previous
-- image runs against this schema unchanged.

CREATE OR REPLACE FUNCTION channel_membership_moderation_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF current_setting('role', true) IS DISTINCT FROM 'app_user' THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW."bannedAt" IS NOT NULL THEN
            RAISE EXCEPTION 'CHANNEL_MODERATION_COLUMN: bannedAt is not writable by app_user'
                USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW."bannedAt" IS DISTINCT FROM OLD."bannedAt" THEN
            RAISE EXCEPTION 'CHANNEL_MODERATION_COLUMN: bannedAt is not writable by app_user'
                USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    ELSE
        -- DELETE: removing a banned member's row is how a ban would be
        -- escaped, so a banned row is not the member's to delete.
        IF OLD."bannedAt" IS NOT NULL THEN
            RAISE EXCEPTION 'CHANNEL_MODERATION_COLUMN: a banned membership is not deletable by app_user'
                USING ERRCODE = '42501';
        END IF;
        RETURN OLD;
    END IF;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS channel_membership_moderation_guard ON "ChannelMembership";
CREATE TRIGGER channel_membership_moderation_guard
BEFORE INSERT OR UPDATE OR DELETE ON "ChannelMembership"
FOR EACH ROW EXECUTE FUNCTION channel_membership_moderation_guard();

CREATE OR REPLACE FUNCTION channel_post_moderation_guard()
RETURNS TRIGGER AS $$
BEGIN
    IF current_setting('role', true) IS DISTINCT FROM 'app_user' THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW."removedByModerationAt" IS NOT NULL
           OR NEW."autoHiddenAt" IS NOT NULL
           OR NEW."cardKind" IS NOT NULL
           OR NEW."cardPayloadJson" IS NOT NULL
           OR NEW."cardDay" IS NOT NULL
           OR NEW."kind" = 'CARD' THEN
            RAISE EXCEPTION 'CHANNEL_MODERATION_COLUMN: moderation and card columns are not writable by app_user'
                USING ERRCODE = '42501';
        END IF;
    ELSE
        IF NEW."removedByModerationAt" IS DISTINCT FROM OLD."removedByModerationAt"
           OR NEW."autoHiddenAt" IS DISTINCT FROM OLD."autoHiddenAt"
           OR NEW."cardKind" IS DISTINCT FROM OLD."cardKind"
           OR NEW."cardPayloadJson"::text IS DISTINCT FROM OLD."cardPayloadJson"::text
           OR NEW."cardDay" IS DISTINCT FROM OLD."cardDay"
           OR (NEW."kind" IS DISTINCT FROM OLD."kind"
               AND (NEW."kind" = 'CARD' OR OLD."kind" = 'CARD')) THEN
            RAISE EXCEPTION 'CHANNEL_MODERATION_COLUMN: moderation and card columns are not writable by app_user'
                USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS channel_post_moderation_guard ON "ChannelPost";
CREATE TRIGGER channel_post_moderation_guard
BEFORE INSERT OR UPDATE ON "ChannelPost"
FOR EACH ROW EXECUTE FUNCTION channel_post_moderation_guard();
