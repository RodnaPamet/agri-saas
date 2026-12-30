/**
 * One thing told to a farm's OWNER/ADMIN members by a scheduled job, each once
 * per `key`: a row in «Известия» in the person's own language, and one push
 * for whatever THIS run wrote (`sweep-push`).
 *
 * `Notification.message` is plain text kept long after, and a push is read on
 * a locked screen: pass counts and dates, never a third party's name.
 *
 * @module app-layer/notifications/tell-managers
 */
import type { Prisma } from '@prisma/client';
import prisma from '@/lib/prisma';
import { RELATED_READ_CAP, warnIfReadCapped } from '@/app-layer/jobs/per-farm-scan';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { publishFreshNotifications } from './publish-fresh';
import { newRowId, rowsWrittenBy } from './rows-written';
import { queueSweepPushes, type SweptRow } from './sweep-push';

/** One thing to tell one farm. */
export interface FarmNews {
    tenantId: string;
    /** Told once per person for as long as the row exists. */
    key: string;
    /** Catalogue keys, and what they interpolate. */
    title: string;
    body: string;
    said: Record<string, string>;
    /** The page it opens in the farm with this slug; null when the row says all there is. */
    linkUrl: ((slug: string) => string) | null;
}

/** @returns how many rows were written. */
export async function tellManagers(job: string, sweep: Parameters<typeof queueSweepPushes>[0], news: readonly FarmNews[]): Promise<number> {
    if (news.length === 0) return 0;
    const people = await prisma.tenantMembership.findMany({
        // Never an erased account: its sole-owner row stays ACTIVE.
        where: { tenantId: { in: [...new Set(news.map((n) => n.tenantId))] }, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] }, user: { pseudonymisedAt: null } },
        select: { tenantId: true, userId: true, tenant: { select: { slug: true } }, user: { select: { uiLanguage: true } } },
        take: RELATED_READ_CAP,
    });
    warnIfReadCapped(job, 'recipients', people.length);

    const recipientOf = new Map<string, SweptRow>();
    const candidates: Array<Prisma.NotificationCreateManyInput & { id: string; dedupeKey: string }> = [];
    for (const { tenantId, key, title, body, said, linkUrl } of news) {
        for (const p of people.filter((m) => m.tenantId === tenantId)) {
            const locale = resolveRecipientLocale(p.user?.uiLanguage ?? null);
            const dedupeKey = `${key}:${p.userId}`;
            recipientOf.set(dedupeKey, { tenantId, userId: p.userId, slug: p.tenant.slug, locale });
            candidates.push({
                id: newRowId(),
                tenantId,
                userId: p.userId,
                type: 'GENERAL',
                title: await translateFor(locale, title, said),
                message: await translateFor(locale, body, said),
                linkUrl: linkUrl?.(p.tenant.slug) ?? null,
                dedupeKey,
            });
        }
    }

    const known = await prisma.notification.findMany({
        where: { dedupeKey: { in: candidates.map((c) => c.dedupeKey) } },
        select: { dedupeKey: true },
        take: RELATED_READ_CAP,
    });
    const seen = new Set(known.map((n) => n.dedupeKey));
    const fresh = candidates.filter((c) => !seen.has(c.dedupeKey));
    if (fresh.length === 0) return 0;

    const { count: notified } = await prisma.notification.createMany({ data: fresh, skipDuplicates: true });
    await publishFreshNotifications(prisma, `notify.${job}`, fresh.map(({ tenantId, userId, dedupeKey }) => ({ tenantId, userId, dedupeKey })));
    const written = await rowsWrittenBy(prisma, fresh, notified);
    await queueSweepPushes(sweep, written.map((row) => recipientOf.get(row.dedupeKey)!));
    return notified;
}
