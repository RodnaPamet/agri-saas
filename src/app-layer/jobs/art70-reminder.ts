/**
 * The two days of чл. 70 ППЗСПЗЗ, told in time (#4096; owner, 2026-12-29):
 * 30 June, by which the contracts for the coming farming year have to be
 * registered with the общинска служба по земеделие, and 31 July, by which the
 * application is handed in. A contract missed at the first cannot be on the
 * second, and both are a year away once missed.
 *
 * Each day is told twice: a month before and in its last week. The first only
 * while a contract still lacks the farmer's own mark «регистриран»; the second
 * only while an application is not marked «Подадох го» for every землище.
 *
 * And чл. 71 (#4098; owner, 2026-12-30): once something in «Ренти» differs from
 * an application that was handed in, that is told too, once for each one handed
 * in, until 15 August.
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
import type { RequestContext } from '@/app-layer/types';
import { getArt70Data, inFarmingYear } from '@/app-layer/usecases/art70';
import { ART70_DEADLINES, ART71_LAST_DAY, farmingYearLabel, upcomingFarmingYear, type Art70Settlement } from '@/lib/arenda/art70';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { translateFor } from '@/lib/i18n/server-messages';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { getPermissionsForRole } from '@/lib/permissions';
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
    /** Why no deadline was looked at. What changed since an application was handed in is a question of its own. */
    skippedReason: 'flag_off' | 'quiet_day' | null;
    /** Farms with a contract in force in the coming farming year. */
    farms: number;
    /** Of those, the farms this run had a deadline to tell. */
    due: number;
    notified: number;
    /** Farms whose handed-in application no longer says what «Ренти» says. */
    changed: number;
    changesNotified: number;
}

export async function runArt70Reminder(options: { tenantId?: string; now?: Date } = {}): Promise<Art70ReminderResult> {
    return runJob(JOB, async () => {
        const result = await remind(options);
        logger.info('art70-reminder.reading', { component: JOB, ...result });
        return result;
    }, { tenantId: options.tenantId });
}

async function remind({ tenantId, now = new Date() }: { tenantId?: string; now?: Date }): Promise<Art70ReminderResult> {
    const quiet = { farms: 0, due: 0, notified: 0 };
    if (!(await isFeatureEnabled('arenda.art70', null))) return { skippedReason: 'flag_off', ...quiet, changed: 0, changesNotified: 0 };
    const today = dayKeyInTz(now, FARM_TIME_ZONE);
    const year = upcomingFarmingYear(today);
    const applied = await readApplied(year, today, tenantId);
    const part = art70PartFor(today);
    const deadline = part ? { skippedReason: null, ...(await tellDeadline(part, year, applied, tenantId)) } : { skippedReason: 'quiet_day' as const, ...quiet };
    return { ...deadline, ...(await tellChanges(year, applied)) };
}

/** Reading the register is the page's own read, so the bell and the page cannot disagree. */
function systemCtx(tenantId: string): RequestContext {
    return {
        requestId: `${JOB}-${tenantId}`,
        userId: 'system',
        tenantId,
        role: 'ADMIN',
        permissions: { canRead: true, canWrite: false, canAdmin: false, canAudit: false, canExport: false },
        appPermissions: getPermissionsForRole('ADMIN'),
    };
}

/** The farms that marked an application for the coming year as handed in, while a change still counts for it. */
async function readApplied(year: number, today: string, tenantId?: string): Promise<Map<string, Art70Settlement[]>> {
    const applied = new Map<string, Art70Settlement[]>();
    if (today > `${year}-${ART71_LAST_DAY}`) return applied;
    const farms = await prisma.art70Filing.groupBy({
        by: ['tenantId'],
        where: { farmingYear: year, tenant: { deletedAt: null }, ...(tenantId ? { tenantId } : {}) },
    });
    for (const farm of farms) {
        try {
            applied.set(farm.tenantId, (await getArt70Data(systemCtx(farm.tenantId), year)).settlements);
        } catch (err) {
            // One farm that cannot be read must not keep the others from being told.
            logger.error('art70-reminder.farm_unread', { component: JOB, tenantId: farm.tenantId, error: err instanceof Error ? err.message : String(err) });
        }
    }
    return applied;
}

async function tellDeadline(
    part: { deadline: Deadline; part: 'month' | 'week' }, year: number, applied: Map<string, Art70Settlement[]>, tenantId?: string,
): Promise<Pick<Art70ReminderResult, 'farms' | 'due' | 'notified'>> {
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
    // Handed in for every землище it has имоти in: nothing left to remind of.
    const done = (farm: string) => applied.get(farm)?.every((s) => s.filed || s.properties.length === 0) ?? false;
    const due = [...total.keys()].filter((farm) => (part.deadline === 'application' ? !done(farm) : (unregistered.get(farm) ?? 0) > 0));

    const [month, day] = ART70_DEADLINES[part.deadline].split('-');
    const notified = await tell(`art70-${part.deadline}`, due.map((farm) => ({
        tenantId: farm,
        key: `${JOB}:${year}:${part.deadline}:${part.part}:${farm}`,
        copy: part.deadline,
        // Counts stand after a label: `translateFor` has no plurals.
        said: {
            date: `${day}.${month}.${year}`,
            year: farmingYearLabel(year),
            total: String(total.get(farm) ?? 0),
            unregistered: String(unregistered.get(farm) ?? 0),
            unlinked: String(unlinked.get(farm) ?? 0),
        },
    })));
    return { farms: total.size, due: due.length, notified };
}

/**
 * чл. 71: a change is handed in again, and by 15 August it still counts for the
 * coming year. Told once for each application handed in (its id is in the key),
 * so the corrected one starts afresh.
 */
async function tellChanges(year: number, applied: Map<string, Art70Settlement[]>): Promise<Pick<Art70ReminderResult, 'changed' | 'changesNotified'>> {
    const [month, day] = ART71_LAST_DAY.split('-');
    let changed = 0;
    const news: News[] = [];
    for (const [tenantId, settlements] of applied) {
        const different = settlements.filter((s) => (s.filed?.changes?.length ?? 0) > 0);
        if (different.length > 0) changed += 1;
        for (const s of different) {
            news.push({
                tenantId,
                key: `art71:${s.filed!.filingId}`,
                copy: 'changed',
                said: {
                    place: s.name ?? `ЕКАТТЕ ${s.ekatte}`,
                    count: String(s.filed!.changes!.length),
                    date: `${day}.${month}.${year}`,
                    year: farmingYearLabel(year),
                },
            });
        }
    }
    return { changed, changesNotified: await tell('art70-changed', news) };
}

/** One thing to tell one farm's OWNER/ADMIN members, once for each `key`. */
interface News {
    tenantId: string;
    key: string;
    copy: Deadline | 'changed';
    said: Record<string, string>;
}

async function tell(sweep: Parameters<typeof queueSweepPushes>[0], news: News[]): Promise<number> {
    if (news.length === 0) return 0;
    const people = await prisma.tenantMembership.findMany({
        // Never an erased account: its sole-owner row stays ACTIVE.
        where: { tenantId: { in: [...new Set(news.map((n) => n.tenantId))] }, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] }, user: { pseudonymisedAt: null } },
        select: { tenantId: true, userId: true, tenant: { select: { slug: true } }, user: { select: { uiLanguage: true } } },
        take: RELATED_READ_CAP,
    });
    warnIfReadCapped(JOB, 'recipients', people.length);

    const recipientOf = new Map<string, SweptRow>();
    const candidates: Array<Prisma.NotificationCreateManyInput & { id: string; dedupeKey: string }> = [];
    for (const { tenantId, key, copy, said } of news) {
        for (const p of people.filter((m) => m.tenantId === tenantId)) {
            const locale = resolveRecipientLocale(p.user?.uiLanguage ?? null);
            const dedupeKey = `${key}:${p.userId}`;
            recipientOf.set(dedupeKey, { tenantId, userId: p.userId, slug: p.tenant.slug, locale });
            candidates.push({
                id: newRowId(),
                tenantId,
                userId: p.userId,
                type: 'GENERAL',
                title: await translateFor(locale, `notifications.art70Reminder.${copy}Title`, said),
                message: await translateFor(locale, `notifications.art70Reminder.${copy}Body`, said),
                linkUrl: `/t/${p.tenant.slug}/rent/art70`,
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
    await publishFreshNotifications(prisma, 'notify.art70-reminder', fresh.map(({ tenantId, userId, dedupeKey }) => ({ tenantId, userId, dedupeKey })));
    const written = await rowsWrittenBy(prisma, fresh, notified);
    await queueSweepPushes(sweep, written.map((row) => recipientOf.get(row.dedupeKey)!));
    return notified;
}
