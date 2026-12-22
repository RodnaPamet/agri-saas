/**
 * DSA Art 24(3) — record each calendar month's active recipients (#3703).
 *
 * A provider must give the Digital Services Coordinator its average monthly
 * active recipients ON REQUEST. The owner chose the method (ADR 0002, OD37):
 * distinct signed-in accounts with any authenticated activity in a calendar
 * month, averaged over six months, taken from the usage events already
 * recorded. Anonymous visitors are not counted.
 *
 * ## Why it has to be RECORDED, not computed on request
 *
 * `UsageEvent` rows are deleted after `USAGE_EVENT_RETENTION_DAYS` (90). A
 * six-month average asked for in June cannot be recomputed from events that
 * stopped existing in March, so each month's figure is written down once the
 * month has closed and while every one of its events still exists.
 *
 * ## Which months
 *
 * Every CLOSED calendar month (Europe/Sofia) from `DSA_FIRST_MEASURABLE_MONTH`
 * on that has no row yet AND whose
 * first instant is still inside the retention window — so every event of that
 * month still exists and the count is complete. A month that has started to
 * age out is skipped rather than recorded short: a figure for a regulator that
 * is silently low is worse than a gap that says it could not be measured.
 * Running DAILY (not on the 1st) is what makes a missed run harmless: the next
 * day records the same month, and a newly deployed job backfills every month
 * still complete.
 *
 * ## What is stored
 *
 * A count. Never an id — the row is a number about the platform, not a list of
 * people, and `DsaMonthlyRecipients` therefore holds no personal data.
 *
 * The caveat to keep visible (`docs/compliance/dsa-size-determination.md` §6):
 * a `UsageEvent` is written when a signed-in client REPORTS a screen or an
 * action, so it is a proxy for "any authenticated activity", not a log of every
 * request. The lawyer is asked to confirm the proxy (#3703).
 *
 * @module app-layer/jobs/dsa-recipient-count
 */
import { prisma as defaultPrisma } from '@/lib/prisma';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { farmWallClockToInstant } from '@/lib/calendar-day-key';
import { USAGE_EVENT_RETENTION_DAYS } from '@/app-layer/telemetry/usage-events';

const DAY_MS = 86_400_000;

/** The months the Art 24(3) average spans (OD37). */
export const DSA_AVERAGE_MONTHS = 6;

/**
 * The first month that CAN be measured. `UsageEvent` was introduced by the
 * `20261101100000_usage_event` migration, so October 2026 has no events
 * because nothing recorded them, not because nobody was active. Recording it
 * as 0 would put a false figure into a regulator's six-month average for good.
 */
export const DSA_FIRST_MEASURABLE_MONTH = '2026-11';

/** `YYYY-MM` of the Sofia calendar month containing `instant`. */
export function sofiaMonthOf(instant: Date): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Sofia',
        year: 'numeric',
        month: '2-digit',
    }).formatToParts(instant);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    return `${year}-${month}`;
}

/** The month before `month` (`YYYY-MM`). */
export function previousMonth(month: string): string {
    const [y, m] = month.split('-').map(Number) as [number, number];
    return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

function nextMonth(month: string): string {
    const [y, m] = month.split('-').map(Number) as [number, number];
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** `[start, end)` of a Sofia calendar month, as instants. */
export function sofiaMonthRange(month: string): { start: Date; end: Date } {
    return {
        start: farmWallClockToInstant(`${month}-01`, '00:00'),
        end: farmWallClockToInstant(`${nextMonth(month)}-01`, '00:00'),
    };
}

/**
 * The closed months whose every event still exists at `now`, oldest first.
 * The current month is never included: it has not closed.
 */
export function completeClosedMonths(now: Date, retentionDays = USAGE_EVENT_RETENTION_DAYS): string[] {
    const oldestKept = new Date(now.getTime() - retentionDays * DAY_MS);
    const out: string[] = [];
    let month = previousMonth(sofiaMonthOf(now));
    // `>=`: an event at exactly the cutoff is still kept (the sweep deletes `<`).
    while (
        month >= DSA_FIRST_MEASURABLE_MONTH
        && sofiaMonthRange(month).start.getTime() >= oldestKept.getTime()
    ) {
        out.unshift(month);
        month = previousMonth(month);
    }
    return out;
}

export interface DsaRecipientCountOptions {
    now?: Date;
    db?: typeof defaultPrisma;
    retentionDays?: number;
}

export interface DsaRecipientCountResult {
    /** Months written by this run. */
    recorded: { month: string; activeRecipients: number }[];
    /** Complete closed months that already had a row. */
    alreadyRecorded: number;
    /** Complete closed months with no usage events at all: logged, not written. */
    notMeasured: string[];
}

export async function runDsaRecipientCount(
    options: DsaRecipientCountOptions = {},
): Promise<DsaRecipientCountResult> {
    return runJob('dsa-recipient-count', async () => {
        const db = options.db ?? defaultPrisma;
        const now = options.now ?? new Date();
        const candidates = completeClosedMonths(now, options.retentionDays);

        const existing = await db.dsaMonthlyRecipients.findMany({
            where: { month: { in: candidates } },
            select: { month: true },
            take: candidates.length,
        });
        const have = new Set(existing.map((r) => r.month));

        const recorded: DsaRecipientCountResult['recorded'] = [];
        const notMeasured: string[] = [];
        // At most four months (90 days), so a bounded loop of one aggregate each.
        for (const month of candidates.filter((m) => !have.has(m))) {
            const { start, end } = sofiaMonthRange(month);
            const rows = await db.$queryRaw<{ n: bigint }[]>`
                SELECT COUNT(DISTINCT "userId") AS n
                FROM "UsageEvent"
                WHERE "receivedAt" >= ${start} AND "receivedAt" < ${end}
            `; // guardrail-allow: n+1 — one aggregate per missing month, at most four
            const activeRecipients = Number(rows[0]?.n ?? 0);
            // Zero events is "not measured", never a figure: in a month the
            // product was live it means recording was broken (the telemetry
            // flag off, or the ingest failing), and a stored 0 would read as
            // a real month with nobody in it. No row, so the next run asks
            // again while the month is still in the window.
            if (activeRecipients === 0) {
                notMeasured.push(month);
                logger.warn('dsa recipient count: month has no usage events, not recorded', {
                    component: 'job',
                    month,
                });
                continue;
            }
            // `skipDuplicates`: two overlapping runs both writing a month keep
            // the first figure rather than failing on the primary key.
            await db.dsaMonthlyRecipients.createMany({
                data: [{ month, activeRecipients }],
                skipDuplicates: true,
            });
            recorded.push({ month, activeRecipients });
        }

        logger.info('dsa recipient count complete', {
            component: 'job',
            recorded: recorded.length,
            notMeasured,
            alreadyRecorded: have.size,
            candidates: candidates.length,
        });
        return { recorded, alreadyRecorded: have.size, notMeasured };
    });
}
