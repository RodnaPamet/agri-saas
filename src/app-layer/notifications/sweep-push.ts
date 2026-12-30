/**
 * The push half of the daily contract sweeps (#2929; owner, 2026-12-28): a
 * rent contract about to expire, and a grain delivery period about to end.
 *
 * ## One push per person per farm per run, not one per contract
 *
 * Rent contracts of one farm usually end on the same day, so one alert each
 * would be dozens in a minute. The list has a row per contract; the push says
 * there is something in it. `collapseKey` names the farm, so tomorrow's
 * replaces today's on the lock screen.
 *
 * ## The words name nothing
 *
 * No field, party, date or tonnage: the lock screen is readable by anyone and
 * Apple reads the payload (#1999). The list has all of it.
 *
 * ## It opens «Известия»
 *
 * One push stands for several contracts, and the iPhone app has no screen for
 * rent or grain contracts: its `PushLink` answers nil for `/rent` and
 * `/grain/contracts` and the tap would open nothing. Both clients have
 * `/notifications`, which is also where the 06:00 summary leads.
 *
 * Preference, quiet hours and devices are `push-send`'s to decide, at send time.
 */
import type { ModuleKey } from '@prisma/client';

import { enqueue } from '@/app-layer/jobs/queue';
import { getAvailableModulesForTenant } from '@/lib/entitlements-server';
import type { Locale } from '@/lib/i18n/locales';
import { translateFor } from '@/lib/i18n/server-messages';
import { logger } from '@/lib/observability/logger';
import { within } from '@/lib/within';

/** An unreachable queue must not hold the job for ever. */
const QUEUE_LIMIT_MS = 10_000;

const SWEEPS = {
    'lease-expiry': {
        /** `/rent` is behind no module. */
        module: null,
        one: {
            title: 'notifications.leaseExpiring.title',
            body: 'notifications.leaseExpiring.pushBody',
        },
        many: {
            title: 'notifications.leaseExpiring.pushTitleMany',
            body: 'notifications.leaseExpiring.pushBodyMany',
        },
    },
    'art70-registration': {
        module: null,
        one: { title: 'notifications.art70Reminder.registrationPushTitle', body: 'notifications.art70Reminder.registrationPush' },
        many: { title: 'notifications.art70Reminder.registrationPushTitle', body: 'notifications.art70Reminder.registrationPush' },
    },
    'art70-application': {
        module: null,
        one: { title: 'notifications.art70Reminder.applicationPushTitle', body: 'notifications.art70Reminder.applicationPush' },
        many: { title: 'notifications.art70Reminder.applicationPushTitle', body: 'notifications.art70Reminder.applicationPush' },
    },
    'art70-changed': {
        module: null,
        one: { title: 'notifications.art70Reminder.changedPushTitle', body: 'notifications.art70Reminder.changedPush' },
        many: { title: 'notifications.art70Reminder.changedPushTitle', body: 'notifications.art70Reminder.changedPush' },
    },
    'law-white-spots': {
        module: null,
        one: { title: 'notifications.lawReminder.whiteSpotsPushTitle', body: 'notifications.lawReminder.whiteSpotsPush' },
        many: { title: 'notifications.lawReminder.whiteSpotsPushTitle', body: 'notifications.lawReminder.whiteSpotsPush' },
    },
    'law-late-rent': {
        module: null,
        one: { title: 'notifications.lawReminder.lateRentPushTitle', body: 'notifications.lawReminder.lateRentPush' },
        many: { title: 'notifications.lawReminder.lateRentPushTitle', body: 'notifications.lawReminder.lateRentPush' },
    },
    'law-subsidy-start': {
        module: null,
        one: { title: 'notifications.lawReminder.subsidyStartPushTitle', body: 'notifications.lawReminder.subsidyStartPush' },
        many: { title: 'notifications.lawReminder.subsidyStartPushTitle', body: 'notifications.lawReminder.subsidyStartPush' },
    },
    'law-subsidy-end': {
        module: null,
        one: { title: 'notifications.lawReminder.subsidyEndPushTitle', body: 'notifications.lawReminder.subsidyEndPush' },
        many: { title: 'notifications.lawReminder.subsidyEndPushTitle', body: 'notifications.lawReminder.subsidyEndPush' },
    },
    'law-insurance': {
        module: null,
        one: { title: 'notifications.lawReminder.insurancePushTitle', body: 'notifications.lawReminder.insurancePush' },
        many: { title: 'notifications.lawReminder.insurancePushTitle', body: 'notifications.lawReminder.insurancePush' },
    },
    'expiry-product': {
        module: 'INVENTORY',
        one: { title: 'notifications.expiryReminder.productPushTitle', body: 'notifications.expiryReminder.productPush' },
        many: { title: 'notifications.expiryReminder.productPushTitle', body: 'notifications.expiryReminder.productPush' },
    },
    'expiry-machine': {
        module: null,
        one: { title: 'notifications.expiryReminder.machinePushTitle', body: 'notifications.expiryReminder.machinePush' },
        many: { title: 'notifications.expiryReminder.machinePushTitle', body: 'notifications.expiryReminder.machinePush' },
    },
    'expiry-certificate': {
        module: null,
        one: { title: 'notifications.expiryReminder.certificatePushTitle', body: 'notifications.expiryReminder.certificatePush' },
        many: { title: 'notifications.expiryReminder.certificatePushTitle', body: 'notifications.expiryReminder.certificatePush' },
    },
    'contract-delivery': {
        module: 'GRAIN',
        one: {
            title: 'notifications.contractDeliveryWindow.closingTitle',
            body: 'notifications.contractDeliveryWindow.pushBody',
        },
        many: {
            title: 'notifications.contractDeliveryWindow.pushTitleMany',
            body: 'notifications.contractDeliveryWindow.pushBodyMany',
        },
    },
} as const satisfies Record<string, {
    module: ModuleKey | null;
    one: { title: string; body: string };
    many: { title: string; body: string };
}>;

/** One notification row this run wrote, and whom it is for. */
export interface SweptRow {
    tenantId: string;
    userId: string;
    slug: string;
    locale: Locale;
}

/**
 * Call AFTER the rows are stored, with only the rows THIS run wrote: the rows'
 * `dedupeKey` is what stops a second push, and nothing here repeats it.
 *
 * Never throws. A run that failed here would be retried, find its rows already
 * written, and push nobody else.
 *
 * @returns how many pushes were queued.
 */
export async function queueSweepPushes(
    sweep: keyof typeof SWEEPS,
    rows: readonly SweptRow[],
): Promise<number> {
    const { module: moduleKey, one, many } = SWEEPS[sweep];

    const byFarm = new Map<string, Map<string, { row: SweptRow; count: number }>>();
    for (const row of rows) {
        const people = byFarm.get(row.tenantId) ?? new Map<string, { row: SweptRow; count: number }>();
        const seen = people.get(row.userId);
        people.set(row.userId, { row, count: (seen?.count ?? 0) + 1 });
        byFarm.set(row.tenantId, people);
    }

    let queued = 0;
    for (const [tenantId, people] of byFarm) {
        try {
            // A farm that switched the module off has no such screen to open.
            if (moduleKey && !(await getAvailableModulesForTenant(tenantId)).includes(moduleKey)) continue;
        } catch (err) {
            warnFailed(sweep, tenantId, err);
            continue;
        }
        await Promise.all([...people].map(async ([recipientUserId, { row, count }]) => {
            try {
                const copy = count > 1 ? many : one;
                const pushBody = await translateFor(row.locale, copy.body);
                const title = await translateFor(row.locale, copy.title);
                await within(QUEUE_LIMIT_MS, enqueue('push-send', {
                    tenantId,
                    recipientUserId,
                    title,
                    body: pushBody,
                    link: `/t/${row.slug}/notifications`,
                    collapseKey: `${sweep}-${tenantId}`,
                }));
                queued += 1;
            } catch (err) {
                warnFailed(sweep, tenantId, err);
            }
        }));
    }
    return queued;
}

function warnFailed(sweep: string, tenantId: string, err: unknown): void {
    logger.warn('sweep_push.enqueue_failed', {
        component: 'notifications',
        sweep,
        tenantId,
        error: err instanceof Error ? err.message : String(err),
    });
}
