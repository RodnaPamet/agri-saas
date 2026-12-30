/**
 * The yearly legal dates (#4110) against a real database: what is told on which
 * day, to whom, how often and in what words. Every run is scoped to a farm of
 * this file.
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
import { farmingYearUnderWay, lawRemindersFor, runLawReminder } from '@/app-layer/jobs/law-reminder';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const FARM = `law-${TAG}`;
const NO_FIELDS = `law-none-${TAG}`;
const at = (day: string) => new Date(`${day}T07:25:00Z`);
const d = (day: string) => new Date(`${day}T00:00:00Z`);

describe('which dates a day is for', () => {
    it('names each reminder in its own weeks, and nothing in between', () => {
        const said = (day: string) => lawRemindersFor(`2027-${day}`).join(' ');
        expect(['12-09', '12-10', '12-31', '01-01', '01-10', '01-11', '02-14', '02-15', '03-05', '03-06', '04-30', '05-01', '05-15', '05-16', '07-31', '08-01', '08-15', '08-16'].map(said)).toEqual([
            '', 'white-spots late-rent', 'white-spots late-rent', 'white-spots late-rent', 'white-spots late-rent', '',
            '', 'subsidy-start', 'subsidy-start', '', '', 'subsidy-end', 'subsidy-end', '', '', 'insurance', 'insurance', '',
        ]);
    });

    it('counts one farming year on both sides of the New Year', () => {
        expect(['2026-09-30', '2026-10-01', '2026-12-31', '2027-01-01'].map(farmingYearUnderWay)).toEqual([2025, 2026, 2026, 2026]);
    });

    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[law-reminder] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(FARM).not.toBe(NO_FIELDS);
    });
});

describeFn('law-reminder — real database', () => {
    const user = (who: string) => `law-${who}-${TAG}`;
    const rows = (tenantId = FARM) => db.notification.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
    const lateRent = async () => (await rows()).filter((n) => n.dedupeKey?.startsWith('law-late-rent'));
    let parcelId = '';

    beforeAll(async () => {
        for (const id of [FARM, NO_FIELDS]) await db.tenant.create({ data: { id, name: id, slug: id } });
        for (const [who, role, uiLanguage] of [['owner', 'OWNER', 'bg'], ['admin', 'ADMIN', 'en'], ['editor', 'EDITOR', 'bg']] as const) {
            const email = `${user(who)}@example.test`;
            await db.user.create({ data: { id: user(who), email, emailHash: hashForLookup(email), uiLanguage } });
            await db.tenantMembership.create({ data: { tenantId: FARM, userId: user(who), role, status: 'ACTIVE' } });
        }
        await db.tenantMembership.create({ data: { tenantId: NO_FIELDS, userId: user('owner'), role: 'OWNER', status: 'ACTIVE' } });
        const loc = await db.location.create({ data: { tenantId: FARM, name: 'Loc' } });
        parcelId = (await db.parcel.create({ data: { tenantId: FARM, locationId: loc.id, name: 'P', areaHa: 1 } })).id;
    });
    beforeEach(() => enqueueMock.mockClear());
    afterEach(async () => {
        const where = { tenantId: { in: [FARM, NO_FIELDS] } };
        await db.notification.deleteMany({ where });
        await db.leasePayment.deleteMany({ where });
        await db.parcelLease.deleteMany({ where });
    });
    afterAll(async () => {
        const where = { tenantId: { in: [FARM, NO_FIELDS] } };
        await db.parcel.deleteMany({ where });
        await db.location.deleteMany({ where });
        await db.auditLog.deleteMany({ where }).catch(() => undefined);
        await db.tenant.deleteMany({ where: { id: { in: [FARM, NO_FIELDS] } } }).catch(() => undefined);
        await db.user.deleteMany({ where: { id: { in: ['owner', 'admin', 'editor'].map(user) } } }).catch(() => undefined);
        await db.$disconnect();
    });

    /** 10 дка at 50 €/дка: 500 € a season. */
    const lease = (over: Record<string, unknown> = {}) => db.parcelLease.create({
        data: { tenantId: FARM, parcelId, lessorName: 'Синт Наемодател', startDate: d('2020-10-01'), endDate: d('2034-09-30'), rentAmount: 50, rentUnit: '€/дка', ...over },
    });
    const pay = (leaseId: string, amountPaid: number, seasonYear = 2026, unit = '€/дка') =>
        db.leasePayment.create({ data: { tenantId: FARM, leaseId, seasonYear, amountPaid, unit, paidAt: d('2026-10-05') } });

    it('tells the owner and the admin once, each in their language, with one push each', async () => {
        expect(await runLawReminder({ tenantId: FARM, now: at('2026-12-31') })).toEqual({ due: ['white-spots', 'late-rent'], farms: 1, notified: { 'white-spots': 2, 'late-rent': 0 }, unread: 0 });
        const told = await rows();
        expect(told.map((n) => n.userId).sort()).toEqual([user('admin'), user('owner')]);
        const bg = told.find((n) => n.userId === user('owner'))!;
        expect(bg).toMatchObject({ title: 'Плащане за „бели петна“: до около 10 януари', linkUrl: null });
        expect(bg.message).toContain('2026/2027');
        expect(told.find((n) => n.userId === user('admin'))!.title).toContain('10 January');
        const pushes = enqueueMock.mock.calls.filter(([name]) => name === 'push-send').map(([, p]) => p as { body: string; link: string });
        expect(pushes).toHaveLength(2);
        expect(pushes.every((p) => p.link === `/t/${FARM}/notifications`)).toBe(true);
        // Across the New Year it is still the same reminder.
        enqueueMock.mockClear();
        expect((await runLawReminder({ tenantId: FARM, now: at('2027-01-05') })).notified).toEqual({ 'white-spots': 0, 'late-rent': 0 });
        expect(enqueueMock).not.toHaveBeenCalled();
        // And next year it is a new one.
        expect((await runLawReminder({ tenantId: FARM, now: at('2027-12-10') })).notified['white-spots']).toBe(2);
    });

    it('says nothing on a quiet day, and nothing to a farm without fields', async () => {
        expect(await runLawReminder({ tenantId: FARM, now: at('2027-06-01') })).toEqual({ due: [], farms: 0, notified: {}, unread: 0 });
        expect(await runLawReminder({ tenantId: NO_FIELDS, now: at('2026-12-31') })).toMatchObject({ farms: 0, notified: { 'white-spots': 0 } });
        expect([...await rows(), ...await rows(NO_FIELDS)]).toEqual([]);
    });

    it('counts the аренда contracts not fully paid for the year that ended, and names nobody', async () => {
        const [part, full] = [await lease(), await lease()];
        await lease();
        await pay(part.id, 300);
        await pay(full.id, 500);
        await runLawReminder({ tenantId: FARM, now: at('2026-12-31') });
        const [row] = (await lateRent()).filter((n) => n.userId === user('owner'));
        expect(row).toMatchObject({ title: 'Неплатена аренда за 2025/2026', linkUrl: `/t/${FARM}/rent` });
        expect(row.message).toContain('Брой: 2.');
        expect(row.message).not.toContain('Синт');
    });

    it.each([
        ['a наем contract', { kind: 'NAEM' }],
        ['one with no price', { rentAmount: null }],
        ['one that began after that year', { startDate: d('2026-10-01') }],
        ['one already over', { endDate: d('2026-09-30') }],
        ['one taken off', { deletedAt: new Date() }],
    ])('leaves out %s', async (_what, over) => {
        await lease(over);
        await runLawReminder({ tenantId: FARM, now: at('2026-12-31') });
        expect(await lateRent()).toEqual([]);
        // The control: the same contract without that property is counted.
        await lease();
        await runLawReminder({ tenantId: FARM, now: at('2026-12-31') });
        expect((await lateRent())[0].message).toMatch(/(Брой|Number): 1\./);
    });

    it('leaves out a contract paid partly in produce, where what is left is unknown', async () => {
        await pay((await lease()).id, 1000, 2026, 'кг/дка');
        await runLawReminder({ tenantId: FARM, now: at('2026-12-31') });
        expect(await lateRent()).toEqual([]);
    });

    it.each([
        ['2027-02-15', '2027-03-05', 'Заявления за подпомагане: от 1 март', '15 май'],
        ['2027-05-01', '2027-05-15', 'Заявления за подпомагане: до 15 май', 'анкетна карта'],
        ['2027-08-01', '2027-08-15', 'Документи за застраховката: до 15 август', 'полица'],
    ])('tells once between %s and %s: %s', async (first, last, title, words) => {
        await runLawReminder({ tenantId: FARM, now: at(first) });
        await runLawReminder({ tenantId: FARM, now: at(last) });
        const told = (await rows()).filter((n) => n.userId === user('owner'));
        expect(told).toHaveLength(1);
        expect(told[0].title).toBe(title);
        expect(told[0].message).toContain(words);
        // Every placeholder was filled and every key found.
        expect(`${told[0].title}${told[0].message}`).not.toMatch(/\{|lawReminder/);
    });
});
