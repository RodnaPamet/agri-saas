/**
 * The days of the year a farm loses money by missing (#4110; owner,
 * 2026-12-30: «build the reminders as push notifications and in the list»).
 * Each is told once a year, in the weeks before it:
 *
 * - `white-spots`: the «бели петна» of the order for the farming year are paid
 *   within three months of its publication, which is due by 10 October, so by
 *   about 10 January (ЗСПЗЗ чл. 37в, ал. 5 and 7). Unpaid, it is three times
 *   the sum and no place in the next agreement.
 * - `late-rent`: аренда left unpaid for over three months lets the lessor
 *   cancel the contract (ЗАЗ чл. 8, ал. 5; чл. 28, ал. 1), which for a year
 *   ending on 1 October is the start of January.
 * - `subsidy-start` and `subsidy-end`: applications are taken from 1 March to
 *   15 May (Наредба № 4 от 2023 г., чл. 5), and the yearly анкетна карта until
 *   the same day (Наредба № 3 от 1999 г., чл. 5, ал. 3).
 * - `insurance`: the papers for the premium subsidy, by 15 August (Наредба № 2
 *   от 2025 г., чл. 8, ал. 3).
 *
 * `late-rent` counts the farm's own contracts in «Ренти» and speaks only when
 * one is unpaid. The app cannot know who was given «бели петна» or asked for a
 * subsidy, so the rest go to every farm with fields and say «ако».
 *
 * The 30 April declaration of ЗЗР чл. 24 is left out on purpose: it binds only
 * those in the register of чл. 22, and nothing here says who they are.
 *
 * `dedupeKey` names the reminder and its year, so a daily run tells each person
 * once, and a farm that joins mid-window is told the next day.
 *
 * @module app-layer/jobs/law-reminder
 */
import prisma from '@/lib/prisma';
import { tellManagers, type FarmNews } from '@/app-layer/notifications/tell-managers';
import type { RequestContext } from '@/app-layer/types';
import { countUnpaidArenda } from '@/app-layer/usecases/rent-roll';
import { farmingYearLabel } from '@/lib/arenda/art70';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { getPermissionsForRole } from '@/lib/permissions';
import { RELATED_READ_CAP, warnIfReadCapped } from './per-farm-scan';

const JOB = 'law-reminder';

export type LawReminder = 'white-spots' | 'late-rent' | 'subsidy-start' | 'subsidy-end' | 'insurance';

/** Told from the first day to the last (`MM-DD`). A window over the New Year is two. */
const WINDOWS: ReadonlyArray<{ which: LawReminder; from: string; to: string }> = [
    { which: 'white-spots', from: '12-10', to: '12-31' },
    { which: 'white-spots', from: '01-01', to: '01-10' },
    { which: 'late-rent', from: '12-10', to: '12-31' },
    { which: 'late-rent', from: '01-01', to: '01-10' },
    { which: 'subsidy-start', from: '02-15', to: '03-05' },
    { which: 'subsidy-end', from: '05-01', to: '05-15' },
    { which: 'insurance', from: '08-01', to: '08-15' },
];

/** What is told on a day (`YYYY-MM-DD`). */
export function lawRemindersFor(today: string): LawReminder[] {
    const day = today.slice(5);
    return WINDOWS.filter((w) => day >= w.from && day <= w.to).map((w) => w.which);
}

/** The calendar year the farming year under way began in: 2026 on both sides of the New Year of 2027. */
export function farmingYearUnderWay(today: string): number {
    const year = Number(today.slice(0, 4));
    return today.slice(5) >= '10-01' ? year : year - 1;
}

const COPY: Record<LawReminder, string> = {
    'white-spots': 'whiteSpots',
    'late-rent': 'lateRent',
    'subsidy-start': 'subsidyStart',
    'subsidy-end': 'subsidyEnd',
    insurance: 'insurance',
};

export interface LawReminderResult {
    /** What this day of the year is for; empty on a quiet one. */
    due: LawReminder[];
    /** Farms with at least one field. */
    farms: number;
    /** Rows written, by reminder. */
    notified: Partial<Record<LawReminder, number>>;
    /** Farms whose rents could not be read. */
    unread: number;
}

export async function runLawReminder(options: { tenantId?: string; now?: Date } = {}): Promise<LawReminderResult> {
    return runJob(JOB, async () => {
        const result = await remind(options);
        logger.info('law-reminder.reading', { component: JOB, ...result });
        return result;
    }, { tenantId: options.tenantId });
}

async function remind({ tenantId, now = new Date() }: { tenantId?: string; now?: Date }): Promise<LawReminderResult> {
    const today = dayKeyInTz(now, FARM_TIME_ZONE);
    const due = lawRemindersFor(today);
    const result: LawReminderResult = { due, farms: 0, notified: {}, unread: 0 };
    if (due.length === 0) return result;

    const farms = await prisma.tenant.findMany({
        where: { deletedAt: null, parcels: { some: { deletedAt: null } }, ...(tenantId ? { id: tenantId } : {}) },
        select: { id: true },
        take: RELATED_READ_CAP,
    });
    warnIfReadCapped(JOB, 'farms', farms.length);
    result.farms = farms.length;

    for (const which of due) {
        const news: FarmNews[] = [];
        for (const { id } of farms) {
            if (which !== 'late-rent') {
                news.push(newsOf(which, id, today, {}));
                continue;
            }
            try {
                const count = await countUnpaidArenda(systemCtx(id), farmingYearUnderWay(today), now);
                if (count > 0) news.push(newsOf(which, id, today, { count: String(count) }));
            } catch (err) {
                // One farm that cannot be read must not keep the others from being told.
                result.unread += 1;
                logger.error('law-reminder.farm_unread', { component: JOB, tenantId: id, error: err instanceof Error ? err.message : String(err) });
            }
        }
        result.notified[which] = await tellManagers(JOB, `law-${which}`, news);
    }
    return result;
}

function newsOf(which: LawReminder, tenantId: string, today: string, said: Record<string, string>): FarmNews {
    const begun = farmingYearUnderWay(today);
    return {
        tenantId,
        key: `law-${which}:${begun}:${tenantId}`,
        title: `notifications.lawReminder.${COPY[which]}Title`,
        body: `notifications.lawReminder.${COPY[which]}Body`,
        said: { year: farmingYearLabel(which === 'late-rent' ? begun - 1 : begun), ...said },
        linkUrl: which === 'late-rent' ? (slug) => `/t/${slug}/rent` : null,
    };
}

/** The rents are read by the page's own rule, so the reminder and «Ренти» cannot disagree. */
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
