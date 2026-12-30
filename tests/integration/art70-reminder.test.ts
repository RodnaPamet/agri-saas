/**
 * The чл. 70 deadlines (#4096) against a real database: who is told, when, how
 * often and in what words. Every run is scoped to a farm of this file.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

let flagOn = true;
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: async (key: string) => key === 'arenda.art70' && flagOn,
}));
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
import { art70PartFor, runArt70Reminder } from '@/app-layer/jobs/art70-reminder';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const FARM = `a70r-${TAG}`;
const EMPTY = `a70r-none-${TAG}`;
const at = (day: string) => new Date(`${day}T07:20:00Z`);
const d = (day: string) => new Date(`${day}T00:00:00Z`);
const unchanged = { changed: 0, changesNotified: 0 };

describe('which part of the year it is', () => {
    it('speaks in June and July only', () => {
        const said = (day: string) => { const p = art70PartFor(`2027-${day}`); return p && `${p.deadline} ${p.part}`; };
        expect(['05-31', '06-01', '06-22', '06-23', '06-30', '07-01', '07-23', '07-24', '07-31', '08-01', '12-29'].map(said)).toEqual([
            null, 'registration month', 'registration month', 'registration week', 'registration week',
            'application month', 'application month', 'application week', 'application week', null, null,
        ]);
    });

    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[art70-reminder] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(FARM).not.toBe(EMPTY);
    });
});

describeFn('art70-reminder — real database', () => {
    const user = (who: string) => `a70r-${who}-${TAG}`;
    let marked = '';
    const rows = (tenantId = FARM) => db.notification.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });

    beforeAll(async () => {
        for (const id of [FARM, EMPTY]) await db.tenant.create({ data: { id, name: id, slug: id } });
        for (const [who, role, uiLanguage] of [['owner', 'OWNER', 'bg'], ['admin', 'ADMIN', 'en'], ['editor', 'EDITOR', 'bg'], ['gone', 'ADMIN', 'bg']] as const) {
            const email = `${user(who)}@example.test`;
            await db.user.create({ data: { id: user(who), email, emailHash: hashForLookup(email), uiLanguage, ...(who === 'gone' ? { pseudonymisedAt: new Date() } : {}) } });
            await db.tenantMembership.create({ data: { tenantId: FARM, userId: user(who), role, status: 'ACTIVE' } });
        }
        await db.tenantMembership.create({ data: { tenantId: EMPTY, userId: user('owner'), role: 'OWNER', status: 'ACTIVE' } });
        const block = async (tenantId: string) => {
            const loc = await db.location.create({ data: { tenantId, name: 'Loc' } });
            return (await db.parcel.create({ data: { tenantId, locationId: loc.id, name: 'P', areaHa: 1 } })).id;
        };
        const parcelId = await block(FARM);
        const base = { tenantId: FARM, parcelId, startDate: d('2024-10-01'), endDate: d('2034-09-30') };
        marked = (await db.parcelLease.create({ data: { ...base, lessorName: 'Синт Първи' } })).id;
        await db.parcelLease.create({ data: { ...base, lessorName: 'Синт Втори', officeRegistered: true } });
        // Over before the coming year begins, and taken off: neither is counted.
        await db.parcelLease.create({ data: { ...base, lessorName: 'Синт Изтекъл', endDate: d('2027-09-30') } });
        await db.parcelLease.create({ data: { ...base, lessorName: 'Синт Премахнат', deletedAt: new Date() } });
        await db.parcelLease.create({ data: { tenantId: EMPTY, parcelId: await block(EMPTY), lessorName: 'Синт Изтекъл', startDate: d('2020-10-01'), endDate: d('2027-09-30') } });
    });

    afterAll(async () => {
        const where = { tenantId: { in: [FARM, EMPTY] } };
        await db.notification.deleteMany({ where });
        await db.art70Filing.deleteMany({ where });
        await db.leaseProperty.deleteMany({ where });
        await db.landProperty.deleteMany({ where });
        await db.parcelLease.deleteMany({ where });
        await db.parcel.deleteMany({ where });
        await db.location.deleteMany({ where });
        await db.auditLog.deleteMany({ where }).catch(() => undefined);
        await db.tenant.deleteMany({ where: { id: { in: [FARM, EMPTY] } } }).catch(() => undefined);
        await db.user.deleteMany({ where: { id: { in: ['owner', 'admin', 'editor', 'gone'].map(user) } } }).catch(() => undefined);
        await db.$disconnect();
    });

    it('says nothing on a quiet day, or while the flag is off', async () => {
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-05-31') })).toMatchObject({ skippedReason: 'quiet_day', notified: 0 });
        flagOn = false;
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-06-01') })).toMatchObject({ skippedReason: 'flag_off', notified: 0 });
        flagOn = true;
        expect(await rows()).toEqual([]);
    });

    it('tells the owner and the admin once, each in their language, with counts and no names', async () => {
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-06-01') })).toEqual({ skippedReason: null, farms: 1, due: 1, notified: 2, ...unchanged });
        const told = await rows();
        expect(told.map((n) => n.userId).sort()).toEqual([user('admin'), user('owner')]);
        const bg = told.find((n) => n.userId === user('owner'))!;
        expect(bg).toMatchObject({ title: 'Регистрирайте договорите до 30.06.2027', linkUrl: `/t/${FARM}/rent/art70` });
        expect(bg.message).toContain('2027/2028');
        expect(bg.message).toContain('Без отметка „регистриран“: 1.');
        expect(bg.message).toContain('за тази година: 2.');
        expect(told.find((n) => n.userId === user('admin'))!.title).toBe('Register your contracts by 30.06.2027');
        expect(JSON.stringify(told)).not.toContain('Синт');
        // One push each, with nothing of the farm's in it.
        expect(enqueueMock.mock.calls.map((c) => c[0])).toEqual(['push-send', 'push-send']);
        expect(JSON.stringify(enqueueMock.mock.calls)).not.toContain('Синт');
        // The text alone: a random id may hold any four digits.
        const pushed = enqueueMock.mock.calls.map((c) => c[1] as { title: string; body: string });
        expect(JSON.stringify(pushed.map((p) => [p.title, p.body]))).not.toContain('2027');
        expect(pushed.every((p) => p.title && p.body)).toBe(true);

        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-06-22') })).toMatchObject({ due: 1, notified: 0 });
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-06-23') })).toMatchObject({ notified: 2 });
    });

    it('is quiet about registration once every contract is marked, and still tells of the application', async () => {
        await db.parcelLease.update({ where: { id: marked }, data: { officeRegistered: true } });
        await db.notification.deleteMany({ where: { tenantId: FARM } });
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-06-24') })).toEqual({ skippedReason: null, farms: 1, due: 0, notified: 0, ...unchanged });
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-07-01') })).toMatchObject({ due: 1, notified: 2 });
        const bg = (await rows()).find((n) => n.userId === user('owner'))!;
        expect(bg.title).toBe('Заявление по чл. 70 до 31.07.2027');
        expect(bg.message).toContain('Без парцели от регистъра: 2.');
    });

    it('leaves alone a farm with no contract in the coming year', async () => {
        expect(await runArt70Reminder({ tenantId: EMPTY, now: at('2027-07-01') })).toEqual({ skippedReason: null, farms: 0, due: 0, notified: 0, ...unchanged });
        expect(await rows(EMPTY)).toEqual([]);
    });

    describe('once the application is marked as handed in (#4098)', () => {
        let property = '';
        const file = (areaDca: number, day: string) => db.art70Filing.create({
            data: {
                tenantId: FARM, farmingYear: 2027, ekatte: '99873', filedOn: d(day),
                propertiesJson: [{ cadastralId: '99873.1.1', areaDca, landUse: null, choice: 'WISH', contracts: [{ leaseId: marked, kind: 'ARENDA', number: null, startsOn: '2024-10-01', endsOn: '2034-09-30' }] }],
            },
        });
        const told = async () => (await rows()).filter((n) => n.dedupeKey!.startsWith('art71:'));

        beforeAll(async () => {
            await db.notification.deleteMany({ where: { tenantId: FARM } });
            enqueueMock.mockClear();
            property = (await db.landProperty.create({ data: { tenantId: FARM, cadastralId: '99873.1.1', areaDca: 12 } })).id;
            await db.leaseProperty.create({ data: { tenantId: FARM, leaseId: marked, propertyId: property } });
        });

        it('stops reminding of the deadline, and starts again with a землище not handed in', async () => {
            await file(12, '2027-07-05');
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-07-24') })).toEqual({ skippedReason: null, farms: 1, due: 0, notified: 0, ...unchanged });
            const other = (await db.landProperty.create({ data: { tenantId: FARM, cadastralId: '99874.1.1', areaDca: 5 } })).id;
            await db.leaseProperty.create({ data: { tenantId: FARM, leaseId: marked, propertyId: other } });
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-07-24') })).toMatchObject({ due: 1, notified: 2 });
            await db.leaseProperty.deleteMany({ where: { propertyId: other } });
        });

        it('tells of a change once, on a day with no deadline in it too', async () => {
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-08-03') })).toEqual({ skippedReason: 'quiet_day', farms: 0, due: 0, notified: 0, ...unchanged });
            await db.landProperty.update({ where: { id: property }, data: { areaDca: 9 } });
            enqueueMock.mockClear();
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-08-04') })).toMatchObject({ skippedReason: 'quiet_day', notified: 0, changed: 1, changesNotified: 2 });
            const news = await told();
            expect(news.map((n) => n.userId).sort()).toEqual([user('admin'), user('owner')]);
            const bg = news.find((n) => n.userId === user('owner'))!;
            expect(bg).toMatchObject({ title: 'Промени след заявлението по чл. 70', linkUrl: `/t/${FARM}/rent/art70` });
            expect(bg.message).toContain('ЕКАТТЕ 99873. Промени: 1.');
            expect(bg.message).toContain('до 15.08.2027');
            expect(enqueueMock.mock.calls.map((c) => c[0])).toEqual(['push-send', 'push-send']);
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-08-05') })).toMatchObject({ changed: 1, changesNotified: 0 });
        });

        it('is quiet once the corrected one is in, tells of the next change, and stops after 15 August', async () => {
            await file(9, '2027-08-06');
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-08-07') })).toMatchObject(unchanged);
            await db.landProperty.update({ where: { id: property }, data: { areaDca: 8 } });
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-08-16') })).toMatchObject(unchanged);
            flagOn = false;
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-08-15') })).toMatchObject(unchanged);
            flagOn = true;
            expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-08-15') })).toMatchObject({ changed: 1, changesNotified: 2 });
            expect(await told()).toHaveLength(4);
        });
    });
});
