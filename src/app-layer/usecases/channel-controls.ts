/**
 * Slowing, closing and reopening a channel, for the platform's moderators
 * (#3858).
 *
 * `slowModeSeconds` and `archivedAt` have been read since P9.3 and written by
 * nobody: a flooded channel could be slowed only by hand in the database.
 *
 * PRIVILEGED writes, because `Channel` has no `app_user` UPDATE policy. The
 * route is the fence: the platform tenant's console, for a person.
 *
 * Closing DELETES nothing and removes nobody. The channel leaves the directory
 * and takes no posts, answers or new members; what is written stays readable
 * and every membership is kept, so reopening gives back the same channel.
 */
import {
    actorUserIdFor,
    moderatorRefFor,
    type ModerationActor,
} from '@/lib/auth/platform-admin';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import prisma from '@/lib/prisma';
import type { SlowModeSeconds } from '@/lib/channels/slow-mode';

const SETTINGS = {
    id: true,
    key: true,
    nameBg: true,
    nameEn: true,
    memberCount: true,
    slowModeSeconds: true,
    archivedAt: true,
} as const;

export interface ChannelSettings {
    id: string;
    key: string;
    nameBg: string;
    nameEn: string;
    memberCount: number;
    slowModeSeconds: number;
    archivedAt: Date | null;
}

/** Every channel, the closed ones too: the directory leaves those out. */
export function listChannelSettings(): Promise<ChannelSettings[]> {
    return prisma.channel.findMany({ select: SETTINGS, orderBy: { key: 'asc' }, take: 500 });
}

export async function setChannelSettings(input: {
    channelId: string;
    slowModeSeconds?: SlowModeSeconds;
    archived?: boolean;
    actor: ModerationActor;
}): Promise<ChannelSettings> {
    const { before, after } = await prisma.$transaction(async (tx) => {
        // Locked, so two moderators cannot both record the same "before".
        await tx.$queryRaw`SELECT 1 FROM "Channel" WHERE "id" = ${input.channelId} FOR UPDATE`;
        const found = await tx.channel.findUnique({ where: { id: input.channelId }, select: SETTINGS });
        if (!found) throw codedNotFound('CHANNEL_NOT_FOUND', 'That channel does not exist.');
        const saved = await tx.channel.update({
            where: { id: input.channelId },
            data: {
                slowModeSeconds: input.slowModeSeconds,
                // Closing it twice keeps the day it was closed.
                archivedAt:
                    input.archived === undefined
                        ? undefined
                        : input.archived ? found.archivedAt ?? new Date() : null,
            },
            select: SETTINGS,
        });
        return { before: found, after: saved };
    });

    const state = (c: ChannelSettings) => ({
        slowModeSeconds: c.slowModeSeconds,
        archived: c.archivedAt !== null,
    });
    const [from, to] = [state(before), state(after)];
    // Nothing changed, so there is nothing to record.
    if (from.slowModeSeconds === to.slowModeSeconds && from.archived === to.archived) return after;

    // Best-effort and AFTER the commit, as every moderation entry is (#1619): a
    // failing audit writer must not keep a flooded channel open.
    try {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action: 'CHANNEL_SETTINGS_CHANGED',
            actorUserId: actorUserIdFor(input.actor),
            detailsJson: {
                channelId: after.id,
                channelKey: after.key,
                moderatorRef: moderatorRefFor(input.actor),
                from,
                to,
            },
        });
    } catch (err) {
        logger.error('moderation.audit_append_failed', {
            component: 'moderation',
            channelId: after.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
    return after;
}
