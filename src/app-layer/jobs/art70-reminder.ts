/**
 * The two days of чл. 70 ППЗСПЗЗ, told in time (#4096; owner, 2026-12-29):
 * 30 June, by which the contracts for the coming farming year have to be
 * registered with the общинска служба по земеделие, and 31 July, by which the
 * application is handed in. A contract missed at the first cannot be on the
 * second, and both are a year away once missed.
 *
 * Each day is told twice: a month before and in its last week. The first only
 * while a contract still lacks the farmer's own mark «регистриран»; the second
 * cannot know whether the application was handed in, and says so.
 *
 * To the OWNER/ADMIN members of a farm that has a contract in force in the
 * coming farming year, so a farm with no rented land hears nothing. The words
 * are counts only: a lessor's name is a third party's, and
 * `Notification.message` is plain text kept long after (`lease-expiry-sweep`).
 *
 * `dedupeKey` names the year and the part, so the daily run tells each person
 * once per part, and a farm that enters its first contract on 10 June is told
 * the next day. Behind the flag of the page it opens.
 *
 * @module app-layer/jobs/art70-reminder
 */
import type { Prisma } from '@prisma/client';
import prisma from '@/lib/prisma';
import { publishFreshNotifications } from '@/app-layer/notifications/publish-fresh';
import { newRowId, rowsWrittenBy } from '@/app-layer/notifications/rows-written';
import { queueSweepPushes, type SweptRow } from '@/app-layer/notifications/sweep-push';
import { inFarmingYear } from '@/app-layer/usecases/art70';
import { ART70_DEADLINES, farmingYearLabel, upcomingFarmingYear } from '@/lib/arenda/art70';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { translateFor } from '@/lib/i18n/server-messages';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { RELATED_READ_CAP, warnIfReadCapped } from './per-farm-scan';

const JOB = 'art70-reminder';

type Deadline = keyof typeof ART70_DEADLINES;
/** From this day (`MM-DD`) to the deadline, each part told once. */
const PARTS: ReadonlyArray<{ from: string; to: string; deadline: Deadline; part: 'month' | 'week' }> = [
    { from: '06-01', to: '06-22', deadline: 'registration', part: 'month' },
    { from: '06-23', to: ART70_DEADLINES.registration, deadline: 'registration', part: 'week' },
    { from: '07-01', to: '07-23', deadline: 'application', part: 'month' },
    { from: '07-24', to: ART70_DEADLINES.application, deadline: 'application', part: 'week' },
];

/** What is due to be said on a day (`YYYY-MM-DD`), or null for the ten quiet months. */
export function art70PartFor(today: string): { deadline: Deadline; part: 'month' | 'week' } | null {
    const day = today.slice(5);
    const found = PARTS.find((p) => day >= p.from && day <= p.to);
    return found ? { deadline: found.deadline, part: found.part } : null;
}

export interface Art70ReminderResult {
    skippedReason: 'flag_off' | 'quiet_day' | null;
    /** Farms with a contract in force in the coming farming year. */
    farms: number;
    /** Of those, the farms this run had something to tell. */
    due: number;
    notified: number;
}

export async function runArt70Reminder(options: { tenantId?: string; now?: Date } = {}): Promise<Art70ReminderResult> {
    return runJob(JOB, async () => {
        const result = await remind(options);
        logger.info('art70-reminder.reading', { component: JOB, ...result });
        return result;
    }, { tenantId: options.tenantId });
}

async function remind({ tenantId, now = new Date() }: { tenantId?: string; now?: Date }): Promise<Art70ReminderResult> {
    const nothing = { farms: 0, due: 0, notified: 0 };
    const today = dayKeyInTz(now, FARM_TIME_ZONE);
    const part = art70PartFor(today);
    if (!part) return { skippedReason: 'quiet_day', ...nothing };
    if (!(await isFeatureEnabled('arenda.art70', null))) return { skippedReason: 'flag_off', ...nothing };

    const year = upcomingFarmingYear(today);
    const where: Prisma.ParcelLeaseWhereInput = {
        ...inFarmingYear(year),
        tenant: { deletedAt: null },
        ...(tenantId ? { tenantId } : {}),
    };
    const count = async (extra: Prisma.ParcelLeaseWhereInput) => {
        const rows = await prisma.parcelLease.groupBy({ by: ['tenantId'], where: { ...where, ...extra }, _count: { _all: true } });
        return new Map(rows.map((r) => [r.tenantId, r._count._all]));
    };
    const [total, unregistered, unlinked] = await Promise.all([
        count({}),
        count({ officeRegistered: false }),
        count({ properties: { none: { property: { deletedAt: null } } } }),
    ]);
    const due = [...total.keys()].filter((farm) => part.deadline === 'application' || (unregistered.get(farm) ?? 0) > 0);
    if (due.length === 0) return { skippedReason: null, farms: total.size, due: 0, notified: 0 };

    const people = await prisma.tenantMembership.findMany({
        // Never an erased account: its sole-owner row stays ACTIVE.
        where: { tenantId: { in: due }, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] }, user: { pseudonymisedAt: null } },
        select: { tenantId: true, userId: true, tenant: { select: { slug: true } }, user: { select: { uiLanguage: true } } },
        take: RELATED_READ_CAP,
    });
    warnIfReadCapped(JOB, 'recipients', people.length);

    const [month, day] = ART70_DEADLINES[part.deadline].split('-');
    const recipientOf = new Map<string, SweptRow>();
    const candidates: Array<Prisma.NotificationCreateManyInput & { id: string; dedupeKey: string }> = [];
    for (const p of people) {
        const locale = resolveRecipientLocale(p.user?.uiLanguage ?? null);
        // Counts stand after a label: `translateFor` has no plurals.
        const said = {
            date: `${day}.${month}.${year}`,
            year: farmingYearLabel(year),
            total: String(total.get(p.tenantId) ?? 0),
            unregistered: String(unregistered.get(p.tenantId) ?? 0),
            unlinked: String(unlinked.get(p.tenantId) ?? 0),
        };
        const dedupeKey = `${JOB}:${year}:${part.deadline}:${part.part}:${p.tenantId}:${p.userId}`;
        recipientOf.set(dedupeKey, { tenantId: p.tenantId, userId: p.userId, slug: p.tenant.slug, locale });
        candidates.push({
            id: newRowId(),
            tenantId: p.tenantId,
            userId: p.userId,
            type: 'GENERAL',
            title: await translateFor(locale, `notifications.art70Reminder.${part.deadline}Title`, said),
            message: await translateFor(locale, `notifications.art70Reminder.${part.deadline}Body`, said),
            linkUrl: `/t/${p.tenant.slug}/rent/art70`,
            dedupeKey,
        });
    }

    const known = await prisma.notification.findMany({
        where: { dedupeKey: { in: candidates.map((c) => c.dedupeKey) } },
        select: { dedupeKey: true },
        take: RELATED_READ_CAP,
    });
    const seen = new Set(known.map((n) => n.dedupeKey));
    const fresh = candidates.filter((c) => !seen.has(c.dedupeKey));
    if (fresh.length === 0) return { skippedReason: null, farms: total.size, due: due.length, notified: 0 };

    const { count: notified } = await prisma.notification.createMany({ data: fresh, skipDuplicates: true });
    await publishFreshNotifications(prisma, 'notify.art70-reminder', fresh.map(({ tenantId: farm, userId, dedupeKey }) => ({ tenantId: farm, userId, dedupeKey })));
    const written = await rowsWrittenBy(prisma, fresh, notified);
    await queueSweepPushes(`art70-${part.deadline}`, written.map((row) => recipientOf.get(row.dedupeKey)!));
    return { skippedReason: null, farms: total.size, due: due.length, notified };
}
