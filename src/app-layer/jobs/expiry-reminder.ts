/**
 * What the farm holds that runs out (#4110, part 3; owner, 2026-12-30): plant
 * protection products in stock, which are unfit once expired (ЗЗР чл. 51,
 * т. 1), and the next date written on a machine's maintenance record: the
 * yearly inspection (ЗРКЗГТ чл. 16), the sprayer's check, a service.
 *
 * Each is told twice: within 30 days before the day, and within the 30 after
 * it. Nothing older is told, or the first run would announce years of history.
 *
 * To the OWNER/ADMIN members. The names in the words are the farm's own
 * products and machines, and they stay in the list: the push names nothing.
 *
 * A machine's date is answered by a later record of the same kind made from 90
 * days before it on. Not by any later one: a self-propelled sprayer has two
 * inspections, and the yearly one in April must not silence the sprayer's own
 * check in November. `dedupeKey` names the day, so a moved date is told anew.
 *
 * @module app-layer/jobs/expiry-reminder
 */
import prisma from '@/lib/prisma';
import { tellManagers, type FarmNews } from '@/app-layer/notifications/tell-managers';
import { addDays } from '@/lib/agriculture/waiting-period';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { RELATED_READ_CAP, warnIfReadCapped } from './per-farm-scan';

const JOB = 'expiry-reminder';
const DAYS = 30;
/** How long before a machine's date the work may be done and still answer it. */
const EARLY_DAYS = 90;
/** How many products one row names before it says how many there are. */
const NAMED = 3;

export interface ExpiryReminderResult {
    /** Lots of plant protection products, and machine dates, inside the 60 days. */
    lots: number;
    machines: number;
    productsNotified: number;
    machinesNotified: number;
}

export async function runExpiryReminder(options: { tenantId?: string; now?: Date } = {}): Promise<ExpiryReminderResult> {
    return runJob(JOB, async () => {
        const result = await remind(options);
        logger.info('expiry-reminder.reading', { component: JOB, ...result });
        return result;
    }, { tenantId: options.tenantId });
}

const dayOf = (at: Date) => dayKeyInTz(at, FARM_TIME_ZONE);
const shown = (day: string) => day.split('-').reverse().join('.');

async function remind({ tenantId, now = new Date() }: { tenantId?: string; now?: Date }): Promise<ExpiryReminderResult> {
    const today = dayOf(now);
    const window = { gte: new Date(`${addDays(today, -DAYS)}T00:00:00Z`), lt: new Date(`${addDays(today, DAYS + 1)}T00:00:00Z`) };
    const farm = { tenant: { deletedAt: null }, ...(tenantId ? { tenantId } : {}) };

    const [lots, services] = await Promise.all([
        prisma.inventoryLot.findMany({
            where: {
                ...farm, expiresAt: window, deletedAt: null, withdrawnAt: null, isSampleData: false,
                quantityOnHand: { gt: 0 },
                item: { category: 'PESTICIDE', deletedAt: null },
            },
            select: { tenantId: true, expiresAt: true, item: { select: { name: true } } },
            orderBy: [{ tenantId: 'asc' }, { expiresAt: 'asc' }, { id: 'asc' }],
            take: RELATED_READ_CAP,
        }),
        prisma.assetMaintenance.findMany({
            where: { ...farm, nextDueAt: window, asset: { deletedAt: null, status: { not: 'RETIRED' } } },
            select: { id: true, tenantId: true, assetId: true, kind: true, nextDueAt: true, asset: { select: { name: true } } },
            orderBy: { id: 'asc' },
            take: RELATED_READ_CAP,
        }),
    ]);
    warnIfReadCapped(JOB, 'lots', lots.length);
    warnIfReadCapped(JOB, 'services', services.length);

    // One row per farm per expiry day: a delivery is often several products with the same date.
    const byDay = new Map<string, { tenantId: string; day: string; names: Set<string> }>();
    for (const lot of lots) {
        const day = dayOf(lot.expiresAt!);
        const key = `${lot.tenantId}:${day}`;
        const group = byDay.get(key) ?? { tenantId: lot.tenantId, day, names: new Set<string>() };
        group.names.add(lot.item.name);
        byDay.set(key, group);
    }
    const products = [...byDay.values()].map(({ tenantId: id, day, names }): FarmNews => {
        const stage = day < today ? 'Expired' : 'Expiring';
        const list = [...names];
        return {
            tenantId: id,
            key: `expiry-product:${id}:${day}:${stage}`,
            title: `notifications.expiryReminder.product${stage}Title`,
            body: `notifications.expiryReminder.product${stage}Body`,
            said: { date: shown(day), products: `${list.slice(0, NAMED).join(', ')}${list.length > NAMED ? ` +${list.length - NAMED}` : ''}` },
            linkUrl: (slug) => `/t/${slug}/inventory`,
        };
    });

    const machines = (await unanswered(services)).map((s): FarmNews => {
        const day = dayOf(s.nextDueAt!);
        const stage = day < today ? 'Overdue' : 'Due';
        const which = s.kind === 'INSPECTION' ? 'inspection' : 'service';
        return {
            tenantId: s.tenantId,
            key: `expiry-machine:${s.id}:${day}:${stage}`,
            title: `notifications.expiryReminder.${which}${stage}Title`,
            body: `notifications.expiryReminder.${which}${stage}Body`,
            said: { date: shown(day), machine: s.asset.name },
            linkUrl: (slug) => `/t/${slug}/assets/${s.assetId}`,
        };
    });

    return {
        lots: lots.length,
        machines: machines.length,
        productsNotified: await tellManagers(JOB, 'expiry-product', products),
        machinesNotified: await tellManagers(JOB, 'expiry-machine', machines),
    };
}

/** Those the newest record of the same kind on the same machine has not answered. */
async function unanswered<T extends { id: string; assetId: string; kind: string; nextDueAt: Date | null }>(services: T[]): Promise<T[]> {
    if (services.length === 0) return [];
    const newest = await prisma.assetMaintenance.findMany({
        where: { assetId: { in: [...new Set(services.map((s) => s.assetId))] } },
        distinct: ['assetId', 'kind'],
        orderBy: [{ assetId: 'asc' }, { kind: 'asc' }, { openedAt: 'desc' }, { createdAt: 'desc' }],
        select: { id: true, assetId: true, kind: true, openedAt: true },
        take: RELATED_READ_CAP,
    });
    warnIfReadCapped(JOB, 'newest', newest.length);
    const of = new Map(newest.map((n) => [`${n.assetId}:${n.kind}`, n]));
    return services.filter((s) => {
        const last = of.get(`${s.assetId}:${s.kind}`);
        return !last || last.id === s.id || dayOf(last.openedAt) < addDays(dayOf(s.nextDueAt!), -EARLY_DAYS);
    });
}
