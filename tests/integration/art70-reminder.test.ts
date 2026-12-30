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
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-06-01') })).toEqual({ skippedReason: null, farms: 1, due: 1, notified: 2 });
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
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-06-24') })).toEqual({ skippedReason: null, farms: 1, due: 0, notified: 0 });
        expect(await runArt70Reminder({ tenantId: FARM, now: at('2027-07-01') })).toMatchObject({ due: 1, notified: 2 });
        const bg = (await rows()).find((n) => n.userId === user('owner'))!;
        expect(bg.title).toBe('Заявление по чл. 70 до 31.07.2027');
        expect(bg.message).toContain('Без парцели от регистъра: 2.');
    });

    it('leaves alone a farm with no contract in the coming year', async () => {
        expect(await runArt70Reminder({ tenantId: EMPTY, now: at('2027-07-01') })).toEqual({ skippedReason: null, farms: 0, due: 0, notified: 0 });
        expect(await rows(EMPTY)).toEqual([]);
    });
});
