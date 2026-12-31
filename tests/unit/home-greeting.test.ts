/**
 * Home-greeting read-model — the tenant-context DB + the farm-task queue
 * are mocked so we assert the derivation (latest-per-location spray
 * reduction + today's task count), not Prisma.
 */
import type { RequestContext } from '@/app-layer/types';

const db = {
    tenantModuleSettings: { findUnique: jest.fn() },
    location: { findMany: jest.fn() },
    weatherObservation: { findMany: jest.fn() },
};
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, cb: (d: unknown) => unknown) => cb(db),
}));
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {} }));

// listMyFarmTasks is reused for the tasksToday count — mock its shape.
const listMyFarmTasks = jest.fn();
jest.mock('@/app-layer/usecases/farm-task', () => ({
    listMyFarmTasks: (...args: unknown[]) => listMyFarmTasks(...args),
}));

import { getHomeGreeting } from '@/app-layer/usecases/home-greeting';

const ctx = {
    tenantId: 't1',
    userId: 'u',
    requestId: 'r',
    permissions: { canRead: true, canWrite: true, canAdmin: true, canAudit: true },
} as unknown as RequestContext;

// A spray-GOOD reading (all within DEFAULT_SPRAY_THRESHOLDS), UNSUITABLE
// reading (wind over the drift limit), and a CAUTION reading.
const day = (days: number) => { const d = new Date(todayAt(0)); d.setUTCDate(d.getUTCDate() + days); return d; };
const GOOD = { obsDate: day(0), utcOffsetSeconds: 0, tempMeanC: 18, tempMaxC: 23, precipMm: 0, windMaxKmh: 7 };
const UNSUITABLE = { ...GOOD, windMaxKmh: 40 };

/** Build a today-UTC Date with the given hour. */
function todayAt(hour: number): Date {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour));
}
function daysFromNow(days: number): Date {
    return new Date(Date.now() + days * 86_400_000);
}

describe('getHomeGreeting', () => {
    beforeEach(() => {
        db.location.findMany.mockReset();
        db.weatherObservation.findMany.mockReset();
        listMyFarmTasks.mockReset();
        listMyFarmTasks.mockResolvedValue([]);
    });

    it('judges each field on today, not on tomorrow\'s forecast or an older day', async () => {
        db.location.findMany.mockResolvedValue([{ id: 'L1' }, { id: 'L2' }, { id: 'L3' }]);
        db.weatherObservation.findMany.mockResolvedValue([
            { locationId: 'L1', ...UNSUITABLE, obsDate: day(1) },
            // Too hot today, cool tomorrow.
            { locationId: 'L2', ...GOOD, obsDate: day(1) },
            { locationId: 'L1', ...GOOD },
            { locationId: 'L2', ...GOOD, tempMeanC: 27, tempMaxC: 34 },
            // Nothing stored for today at all.
            { locationId: 'L3', ...GOOD, obsDate: day(-1) },
        ]);

        const res = await getHomeGreeting(ctx);

        expect(res.fieldsGoodToSpray).toBe(1);
        expect(res.fieldsWithWeather).toBe(2);
        expect(res.representativeWindKmh).toBe(GOOD.windMaxKmh);
        // No per-location query — exactly ONE weather read across all ids.
        expect(db.weatherObservation.findMany).toHaveBeenCalledTimes(1);
        const arg = db.weatherObservation.findMany.mock.calls[0][0];
        expect(arg.where).toMatchObject({ tenantId: 't1', locationId: { in: ['L1', 'L2', 'L3'] } });
        expect(arg.where.obsDate.gte <= day(-1) && arg.where.obsDate.lte >= day(1)).toBe(true);
        expect(arg.take).toBeGreaterThan(0);
    });

    it('takes today from the field\'s own clock', async () => {
        jest.useFakeTimers({ now: new Date('2027-07-10T22:30:00Z') }); // 01:30 on the 11th in Bulgaria
        try {
            db.location.findMany.mockResolvedValue([{ id: 'L1' }]);
            const row = (iso: string, over = {}) => ({ locationId: 'L1', ...GOOD, utcOffsetSeconds: 10_800, obsDate: new Date(iso), ...over });
            db.weatherObservation.findMany.mockResolvedValue([row('2027-07-11T00:00:00Z'), row('2027-07-10T00:00:00Z', { windMaxKmh: 40 })]);
            expect((await getHomeGreeting(ctx)).fieldsGoodToSpray).toBe(1);
        } finally { jest.useRealTimers(); }
    });

    it('does not count a field with a missing reading as good', async () => {
        db.location.findMany.mockResolvedValue([{ id: 'L1' }, { id: 'L2' }]);
        db.weatherObservation.findMany.mockResolvedValue([
            { locationId: 'L1', ...GOOD, windMaxKmh: null },
            { locationId: 'L2', ...GOOD, tempMaxC: null },
        ]);
        expect(await getHomeGreeting(ctx)).toMatchObject({ fieldsGoodToSpray: 0, fieldsWithWeather: 2, representativeWindKmh: null });
    });

    it('representativeWindKmh is the rounded median wind among GOOD fields', async () => {
        db.location.findMany.mockResolvedValue([{ id: 'L1' }, { id: 'L2' }, { id: 'L3' }]);
        db.weatherObservation.findMany.mockResolvedValue([
            { locationId: 'L1', ...GOOD, windMaxKmh: 2 },
            { locationId: 'L2', ...GOOD, windMaxKmh: 5 },
            { locationId: 'L3', ...GOOD, windMaxKmh: 7 },
        ]);

        const res = await getHomeGreeting(ctx);

        expect(res.fieldsGoodToSpray).toBe(3);
        // median of [4, 10, 13] → 10
        expect(res.representativeWindKmh).toBe(5);
    });

    it('handles Prisma Decimal-shaped values via toNumber()', async () => {
        const dec = (n: number) => ({ toNumber: () => n });
        db.location.findMany.mockResolvedValue([{ id: 'L1' }]);
        db.weatherObservation.findMany.mockResolvedValue([
            { locationId: 'L1', ...GOOD, tempMeanC: dec(18), tempMaxC: dec(23), precipMm: dec(0), windMaxKmh: dec(7) },
        ]);

        const res = await getHomeGreeting(ctx);
        expect(res.fieldsGoodToSpray).toBe(1);
        expect(res.representativeWindKmh).toBe(7);
    });

    it('counts tasks due today (UTC window), ignoring other days + null dueAt', async () => {
        db.location.findMany.mockResolvedValue([]);
        listMyFarmTasks.mockResolvedValue([
            { id: 'a', dueAt: todayAt(2) },        // today → counts
            { id: 'b', dueAt: todayAt(23) },       // today → counts
            { id: 'c', dueAt: daysFromNow(3) },    // future → no
            { id: 'd', dueAt: daysFromNow(-5) },   // past → no
            { id: 'e', dueAt: null },              // unscheduled → no
        ]);

        const res = await getHomeGreeting(ctx);
        expect(res.tasksToday).toBe(2);
        expect(listMyFarmTasks).toHaveBeenCalledWith(ctx);
    });

    it('pure-GRC / no-ag tenant → zeros + null (no throw)', async () => {
        db.location.findMany.mockResolvedValue([]);
        listMyFarmTasks.mockResolvedValue([]);

        const res = await getHomeGreeting(ctx);
        expect(res).toEqual({
            fieldsGoodToSpray: 0,
            fieldsWithWeather: 0,
            representativeWindKmh: null,
            tasksToday: 0,
        });
        // No locations → the weather query is skipped entirely.
        expect(db.weatherObservation.findMany).not.toHaveBeenCalled();
    });

    it('locations exist but none have weather → zeros + null, denominator 0', async () => {
        db.location.findMany.mockResolvedValue([{ id: 'L1' }]);
        db.weatherObservation.findMany.mockResolvedValue([]);

        const res = await getHomeGreeting(ctx);
        expect(res.fieldsWithWeather).toBe(0);
        expect(res.fieldsGoodToSpray).toBe(0);
        expect(res.representativeWindKmh).toBeNull();
    });

    it('counts by what the farm said of its sprayer (#4120)', async () => {
        db.location.findMany.mockResolvedValue([{ id: 'L1' }]);
        db.weatherObservation.findMany.mockResolvedValue([{ locationId: 'L1', ...GOOD, windMaxKmh: 15 }]);
        expect((await getHomeGreeting(ctx)).fieldsGoodToSpray).toBe(0);
        db.tenantModuleSettings.findUnique.mockResolvedValueOnce({ sprayerReducesDrift: true });
        expect((await getHomeGreeting(ctx)).fieldsGoodToSpray).toBe(1);
    });
});
