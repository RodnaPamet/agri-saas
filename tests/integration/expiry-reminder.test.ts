/**
 * What runs out (#4110): products in stock and machine dates, against a real
 * database. Every run is scoped to a farm of this file.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

const enqueueMock = jest.fn(async (..._a: unknown[]) => ({ id: 'job' }));
jest.mock('@/app-layer/jobs/queue', () => ({
    ...jest.requireActual('@/app-layer/jobs/queue'),
    enqueue: (...a: unknown[]) => enqueueMock(...a),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { runExpiryReminder } from '@/app-layer/jobs/expiry-reminder';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const FARM = `exp-${TAG}`;
const OWNER = `exp-owner-${TAG}`;
const NOW = new Date('2027-03-15T07:35:00Z');
const d = (day: string) => new Date(`${day}T00:00:00Z`);

it('reports whether the DB-backed assertions actually ran', () => {
    if (!DB_AVAILABLE) console.warn('\n[expiry-reminder] SKIPPED — no database reachable.\n');
    if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
    expect(FARM).toContain(TAG);
});

describeFn('expiry-reminder — real database', () => {
    const where = { tenantId: FARM };
    const run = (now = NOW) => runExpiryReminder({ tenantId: FARM, now });
    const told = async () => (await db.notification.findMany({ where, orderBy: { title: 'asc' } })).map((n) => ({ title: n.title, message: n.message, linkUrl: n.linkUrl }));
    let unitId = '';
    let createdUnit = false;

    beforeAll(async () => {
        await db.tenant.create({ data: { id: FARM, name: FARM, slug: FARM } });
        const email = `${OWNER}@example.test`;
        await db.user.create({ data: { id: OWNER, email, emailHash: hashForLookup(email), uiLanguage: 'bg' } });
        await db.tenantMembership.create({ data: { ...where, userId: OWNER, role: 'OWNER', status: 'ACTIVE' } });
        const unit = await db.unit.findFirst({ select: { id: true } });
        createdUnit = !unit;
        unitId = (unit ?? await db.unit.create({ data: { key: `l-${TAG}`, name: 'литър', symbol: 'л', measure: 'VOLUME' } })).id;
    });
    beforeEach(() => enqueueMock.mockClear());
    afterEach(async () => {
        await db.notification.deleteMany({ where });
        await db.inventoryLot.deleteMany({ where });
        await db.item.deleteMany({ where });
        await db.assetMaintenance.deleteMany({ where });
        await db.asset.deleteMany({ where });
    });
    afterAll(async () => {
        if (createdUnit) await db.unit.delete({ where: { id: unitId } }).catch(() => undefined);
        await db.auditLog.deleteMany({ where }).catch(() => undefined);
        await db.tenant.deleteMany({ where: { id: FARM } }).catch(() => undefined);
        await db.user.deleteMany({ where: { id: OWNER } }).catch(() => undefined);
        await db.$disconnect();
    });

    let n = 0;
    async function lot(name: string, expires: string, over: Record<string, unknown> = {}, category: 'PESTICIDE' | 'FERTILIZER' = 'PESTICIDE') {
        const item = await db.item.create({ data: { ...where, name, category, defaultUnitId: unitId } });
        return db.inventoryLot.create({ data: { ...where, itemId: item.id, lotCode: `L${++n}`, unitId, quantityOnHand: 5, expiresAt: d(expires), ...over } });
    }
    const machine = (name: string, over: Record<string, unknown> = {}) => db.asset.create({ data: { ...where, name, type: 'TRACTOR', ...over } });
    const service = (assetId: string, openedAt: string, nextDueAt: string | null, kind: 'INSPECTION' | 'SERVICE' = 'INSPECTION') =>
        db.assetMaintenance.create({ data: { ...where, assetId, kind, openedAt: d(openedAt), nextDueAt: nextDueAt ? d(nextDueAt) : null } });

    it('tells products by expiry day, once before it and once after, with one push that names nothing', async () => {
        for (const name of ['Синт А', 'Синт Б', 'Синт В', 'Синт Г']) await lot(name, '2027-04-10');
        expect(await run()).toMatchObject({ lots: 4, productsNotified: 1 });
        const [row] = await told();
        expect(row).toMatchObject({ title: 'Препарати, чийто срок изтича на 10.04.2027', linkUrl: `/t/${FARM}/inventory` });
        expect(row.message).toMatch(/^Синт А, Синт Б, Синт В \+1\. /);
        const pushes = enqueueMock.mock.calls.filter(([name]) => name === 'push-send');
        expect(pushes).toHaveLength(1);
        expect(JSON.stringify(pushes)).not.toContain('Синт');

        expect((await run(new Date('2027-04-10T07:35:00Z'))).productsNotified).toBe(0);
        expect((await run(new Date('2027-04-11T07:35:00Z'))).productsNotified).toBe(1);
        expect((await told()).map((r) => r.title)).toContain('Препарати с изтекъл срок: 10.04.2027');
        expect((await run(new Date('2027-04-12T07:35:00Z'))).productsNotified).toBe(0);
    });

    it.each([
        ['31 days away', '2027-04-15', {}],
        ['over a month past', '2027-02-12', {}],
        ['used up', '2027-04-10', { quantityOnHand: 0 }],
        ['taken off', '2027-04-10', { deletedAt: new Date() }],
        ['sample data', '2027-04-10', { isSampleData: true }],
    ])('leaves out a product that is %s', async (_what, day, over) => {
        await lot('Синт А', day, over);
        await lot('Тор', '2027-04-10', {}, 'FERTILIZER');
        expect(await run()).toMatchObject({ lots: 0, productsNotified: 0 });
        // The control: the first and last day of the window are told.
        await lot('Синт Б', '2027-04-14');
        await lot('Синт В', '2027-02-13');
        expect((await run()).lots).toBe(2);
    });

    it('tells an inspection and a service apart, before the day and after it', async () => {
        const [tractor, trailer] = [await machine('Трактор 1'), await machine('Ремарке 2')];
        await service(tractor.id, '2026-04-01', '2027-04-01');
        await service(trailer.id, '2026-03-01', '2027-03-01', 'SERVICE');
        expect(await run()).toMatchObject({ machines: 2, machinesNotified: 2 });
        const rows = await told();
        expect(rows.map((r) => r.title)).toEqual(['Преглед на Трактор 1 до 01.04.2027', 'Просрочено обслужване на Ремарке 2: 01.03.2027']);
        expect(rows[0].linkUrl).toBe(`/t/${FARM}/assets/${tractor.id}`);
    });

    it('is answered by the work done around the date, not by another inspection long before it', async () => {
        const [done, sprayer] = [await machine('Трактор 1'), await machine('Пръскачка')];
        await service(done.id, '2026-04-01', '2027-04-01');
        await service(done.id, '2027-03-10', '2028-04-01');
        // The sprayer's own check is due in April; its yearly inspection was last June.
        await service(sprayer.id, '2024-04-01', '2027-04-01');
        await service(sprayer.id, '2026-06-01', '2027-06-01');
        expect(await run()).toMatchObject({ machines: 1 });
        expect((await told()).map((r) => r.title)).toEqual(['Преглед на Пръскачка до 01.04.2027']);
    });

    it('tells a certificate 90 days ahead and once after, and never whose', async () => {
        const membership = await db.tenantMembership.findFirstOrThrow({ where: { ...where, userId: OWNER } });
        const until = (day: string | null) => db.tenantMembership.update({ where: { id: membership.id }, data: { applicatorCertUntil: day ? d(day) : null } });
        await until('2027-06-14');
        expect(await run()).toMatchObject({ certificates: 0 });
        await until('2027-06-13');
        expect(await run()).toMatchObject({ certificates: 1, certificatesNotified: 1 });
        expect((await run(new Date('2027-06-14T07:35:00Z'))).certificatesNotified).toBe(1);
        const rows = await told();
        expect(rows.map((r) => r.title)).toEqual(['Изтекъл сертификат за работа с препарати: 13.06.2027', 'Сертификат за работа с препарати изтича на 13.06.2027']);
        expect(JSON.stringify(rows)).not.toContain(OWNER);
        await until(null);
    });

    it('says nothing of a machine that is retired or removed', async () => {
        await service((await machine('Стар', { status: 'RETIRED' })).id, '2026-04-01', '2027-04-01');
        await service((await machine('Махнат', { deletedAt: new Date() })).id, '2026-04-01', '2027-04-01');
        expect(await run()).toMatchObject({ machines: 0, machinesNotified: 0 });
    });
});
