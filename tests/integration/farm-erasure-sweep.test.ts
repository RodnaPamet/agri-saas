/**
 * Erasing a deleted farm (owner decision 2026-12-23), on a real Postgres.
 *
 * The seed puts a row in EVERY table the registry deletes, with every foreign
 * key filled, for two farms. So "nothing is left" ranges over the whole
 * population and not over the tables somebody remembered, and the second farm
 * proves the predicates are the farm's own.
 */
const mockFlag = jest.fn<Promise<boolean>, [string, string | null]>();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => mockFlag(key, userId),
}));

import { createHash, randomUUID } from 'crypto';
import { writeFileSync } from 'fs';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { runFarmErasureSweep } from '@/app-layer/jobs/farm-erasure-sweep';
import { gatherFarmRecord } from '@/app-layer/reports/pdf/farm-record-diary';
import { deleteExpiredFarmDiaries, listFarmDiaries, openFarmDiary } from '@/app-layer/usecases/farm-diary-archive';
import { eraseFarm, findFarmsDueForErasure } from '@/app-layer/usecases/farm-erasure';
import { verifyPlatformChain } from '@/lib/audit/platform-audit-writer';
import { farmLogoStorageKey } from '@/lib/farm-identity/farm-logo';
import { runInTenantContext } from '@/lib/db-context';
import { FARM_DELETE_MODELS } from '@/lib/privacy/farm-erasure-registry';
import appPrisma from '@/lib/prisma';
import { ensureTenantDek, getTenantDek } from '@/lib/security/tenant-key-manager';
import { getProviderByName, getStorageProvider } from '@/lib/storage';

import { makeRequestContext } from '../helpers/make-context';
import { seedFarmRows, type SeededRow } from '../helpers/seed-farm-rows';
import { DB_AVAILABLE, DB_URL } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const id = (name: string) => `t-fe-${name}-${SFX}`;
const [GONE, LIVE, RECENT, STUCK, PAID, RESTORED] = ['gone', 'live', 'recent', 'stuck', 'paid', 'restored'].map(id) as
    [string, string, string, string, string, string];
const FARMS = [GONE, LIVE, RECENT, STUCK, PAID, RESTORED];
const user = `u-fe-${SFX}`;
const other = `u-fe-other-${SFX}`;

const count = async (table: string, column: string, value: string) => Number((await db.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n FROM "${table}" WHERE "${column}" = $1`, value,
))[0]!.n);
const census = async (tenantId: string) => Object.fromEntries(await Promise.all(
    FARM_DELETE_MODELS.map(async (m) => [m, await count(m, 'tenantId', tenantId)] as const),
));
const farm = (tenantId: string) => db.tenant.findUniqueOrThrow({ where: { id: tenantId } });

async function makeFarm(tenantId: string, deletedDaysAgo: number | null) {
    await db.$executeRawUnsafe(
        `INSERT INTO "Tenant"("id","name","slug","context","updatedAt","deletedAt")
         VALUES ($1,$2,$2,'about the farm',NOW(),
                 CASE WHEN $3::int IS NULL THEN NULL ELSE (NOW() AT TIME ZONE 'UTC') - make_interval(days => $3::int) END)`,
        tenantId, `name-${tenantId}`, deletedDaysAgo,
    );
    await ensureTenantDek(tenantId);
}
async function makeFile(tenantId: string, name: string): Promise<string> {
    const key = `tenants/${tenantId}/evidence/2026/06/${name}`;
    await getProviderByName('local').write(key, Buffer.from('bytes'));
    await db.$executeRawUnsafe(
        `UPDATE "FileRecord" SET "pathKey" = $1, "storageProvider" = 'local' WHERE "tenantId" = $2`, key, tenantId,
    );
    return key;
}
const stored = (key: string) => getProviderByName('local').head(key).then(() => true, () => false);

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const readDiary = (tenantId: string, from = daysAgo(3 * 365)) => gatherFarmRecord(
    makeRequestContext('OWNER', { tenantId, userId: user }),
    { kind: 'farm', from: from.toISOString(), to: new Date().toISOString() },
);
/**
 * What the farm did, with each of the ways a treatment falls out of the
 * per-block register: its field was removed, or nothing links it to a block.
 */
async function makeDiary(tenantId: string) {
    const unit = await db.unit.create({ data: { key: `u-${tenantId}`, name: 'l', symbol: 'л/дка', measure: 'RATE' } });
    const item = await db.item.create({
        data: { tenantId, name: 'Препарат', category: 'PESTICIDE', defaultUnitId: unit.id, quarantinePeriodDays: 21 },
    });
    const block = await db.location.create({ data: { tenantId, name: 'Северен блок' } });
    const line = async (
        note: string, completedAt: Date, removed: { field?: Date; task?: Date } = {},
        operationType: 'SPRAY' | 'FERTILIZE' = 'SPRAY',
    ) => {
        const parcel = await db.parcel.create({
            data: { tenantId, locationId: block.id, name: note, areaHa: 3, deletedAt: removed.field },
        });
        const task = await db.task.create({
            data: {
                tenantId, title: note, type: 'FIELD_OPERATION', operationType,
                createdByUserId: user, deletedAt: removed.task,
            },
        });
        await db.operationParcel.create({
            data: {
                tenantId, taskId: task.id, parcelId: parcel.id, productItemId: item.id, doseUnitId: unit.id,
                doseValue: 2, status: 'DONE', completedAt, targetNote: note,
            },
        });
    };
    await line('Ръжда', daysAgo(60));
    await line('Мана', daysAgo(500), { field: daysAgo(100) });
    await line('Оттеглено', daysAgo(70), { task: daysAgo(69) });
    await line('Отдавна', daysAgo(5 * 365));
    await line('Торена', daysAgo(50), {}, 'FERTILIZE');
    await db.logEntry.create({
        data: {
            tenantId, type: 'OBSERVATION', status: 'DONE', createdByUserId: user,
            occurredAt: daysAgo(81), title: 'В блока', locations: { create: { locationId: block.id } },
        },
    });
    // One more than the printed register would take.
    await db.logEntry.createMany({
        data: Array.from({ length: 501 }, (_, i) => ({
            tenantId, type: 'OBSERVATION' as const, status: 'DONE' as const, createdByUserId: user,
            occurredAt: daysAgo(80), title: `Наблюдение ${i}`,
        })),
    });
    // Under the farm's own key, which the erasure destroys.
    await runInTenantContext(makeRequestContext('OWNER', { tenantId, userId: user }), (tx) => tx.farmProfile.updateMany({
        where: { tenantId }, data: { producerName: 'ЗК Пример', eik: '000000000' },
    }));
}

/** The sweep's own order, bounded to this suite: the queue is the whole database's. */
const sweep = () => runFarmErasureSweep({ limit: 1000 });

describeFn('erasing a deleted farm', () => {
    let goneFile = '';
    let liveFile = '';
    const orphan = `tenants/${GONE}/temp/2026/06/orphan.bin`;
    const listing: Record<string, string> = {};
    const shared: SeededRow[] = [];

    beforeAll(async () => {
        for (const u of [user, other]) {
            await db.$executeRawUnsafe(
                `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt") VALUES ($1,$1,$1,NOW())`, u,
            );
        }
        await makeFarm(GONE, 31);
        await makeFarm(LIVE, null);
        await makeFarm(RECENT, 29);
        await makeFarm(PAID, 40);
        for (const t of [GONE, LIVE, RECENT]) {
            shared.push(...await seedFarmRows(db, FARM_DELETE_MODELS, { tenantId: t, userId: user }));
        }
        await makeDiary(GONE);
        await db.$executeRawUnsafe(
            `UPDATE "BillingAccount" SET "stripeSubscriptionId" = NULL WHERE "tenantId" = $1`, GONE,
        );
        // The farm's OWNER is its last, which a trigger refuses to delete.
        await db.$executeRawUnsafe(
            `UPDATE "TenantMembership" SET "role" = 'OWNER', "status" = 'ACTIVE' WHERE "tenantId" = $1`, GONE,
        );
        await db.billingAccount.create({
            data: { tenantId: PAID, stripeCustomerId: `cus-${SFX}`, stripeSubscriptionId: `sub-${SFX}`, status: 'PAST_DUE' },
        });
        goneFile = await makeFile(GONE, 'a.jpg');
        liveFile = await makeFile(LIVE, 'b.jpg');
        await getStorageProvider().write(orphan, Buffer.from('x'));
        await getStorageProvider().write(farmLogoStorageKey(GONE), Buffer.from('x'));

        // The person belongs to both farms and signed in under the one that goes.
        for (const [key, sso] of [['plain', null], ['sso', GONE]] as const) {
            await db.$executeRawUnsafe(
                `INSERT INTO "UserSession"("id","sessionId","userId","tenantId","ssoTenantId","expiresAt")
                 VALUES ($1,$1,$2,$3,$4,NOW() + INTERVAL '5 days')`, `s-${key}-${SFX}`, user, GONE, sso,
            );
        }
        await db.$executeRawUnsafe(
            `INSERT INTO "NativeRefreshToken"("id","tokenHash","userSessionId","userId","tenantId","familyId","expiresAt")
             VALUES ($1,$1,$2,$3,$4,'f',NOW() + INTERVAL '5 days')`, `rt-${SFX}`, `s-plain-${SFX}`, user, GONE,
        );

        const sell = async (key: string, seller: string, buyer: string | null) => {
            const l = await db.exchangeListing.create({
                data: {
                    sellerTenantId: seller, sellerUserId: user, side: 'SELL', commodity: 'wheat', quantityTonnes: 10,
                    regionCode: 'dobrich', regionName: 'Добрич', lat: 43.5, lon: 27.8,
                    description: 'call me', sellerDisplayName: 'Farm', sellerContact: '+359000',
                },
            });
            listing[key] = l.id;
            if (!buyer) return;
            await db.exchangeInquiry.create({
                data: { listingId: l.id, inquirerTenantId: buyer, inquirerUserId: other, message: 'hello', inquirerContact: '+359111' },
            });
            const t = await db.exchangeThread.create({
                data: { listingId: l.id, inquirerTenantId: buyer, inquirerUserId: other },
            });
            // Through the application's client: the body is encrypted, and under
            // which key is the thing being asked.
            await appPrisma.exchangeMessage.create({
                data: { threadId: t.id, senderTenantId: seller, senderUserId: user, body: 'from the seller' },
            });
            await appPrisma.exchangeMessage.create({
                data: { threadId: t.id, senderTenantId: buyer, senderUserId: other, body: 'from the buyer' },
            });
        };
        await sell('sold', GONE, LIVE);
        await sell('unanswered', GONE, null);
        await sell('bought', LIVE, GONE);

        const channel = await db.channel.create({ data: { key: `topic:fe-${SFX}`, kind: 'TOPIC', nameBg: 'x', nameEn: 'x' } });
        await db.channelPost.create({
            data: { channelId: channel.id, authorUserId: user, authorTenantId: GONE, body: 'a public post' },
        });
        await db.contentReport.create({
            data: { subjectKind: 'LISTING', subjectId: listing.unanswered!, reasonCode: 'MISLEADING_LISTING', reporterUserId: other },
        });
    }, 120_000);

    beforeEach(() => { mockFlag.mockReset().mockResolvedValue(true); });

    afterAll(async () => {
        if (DB_AVAILABLE) {
            // The immutable tables refuse a cleanup, as they should.
            await db.$transaction(async (tx) => {
                await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
                for (const t of FARM_DELETE_MODELS) {
                    await tx.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = ANY($1)`, FARMS);
                }
            });
            await db.$executeRawUnsafe(`DELETE FROM "ExchangeListing" WHERE "id" = ANY($1)`, Object.values(listing));
            for (const row of shared.reverse()) {
                await db.$executeRawUnsafe(`DELETE FROM "${row.table}" WHERE "id" = $1`, row.id);
            }
            await db.$executeRawUnsafe(`DELETE FROM "Channel" WHERE "key" = $1`, `topic:fe-${SFX}`);
            await db.$executeRawUnsafe(`DELETE FROM "ContentReport" WHERE "reporterUserId" = $1`, other);
            await db.farmDiaryArchive.deleteMany({ where: { erasedFarmId: { in: FARMS } } });
            await db.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = ANY($1)`, [user, other]);
            await db.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE "id" = ANY($1)`, FARMS);
            for (const t of FARMS) await getStorageProvider().deletePrefix(`tenants/${t}/`);
        }
        await db.$disconnect();
        await appPrisma.$disconnect();
    });

    it('control: the seed reached every table the registry deletes', async () => {
        const seeded = await census(GONE);
        expect(Object.entries(seeded).filter(([, n]) => n === 0)).toEqual([]);
        expect(Object.keys(seeded).length).toBeGreaterThan(100);
    });

    it('with the switch OFF it counts the farms due and changes nothing', async () => {
        mockFlag.mockResolvedValue(false);
        const before = await Promise.all([census(GONE), farm(GONE), census(PAID), farm(PAID)]);
        const { result } = await sweep();
        expect(mockFlag).toHaveBeenCalledWith('farms.erasure-sweep', null);
        expect(result.details).toMatchObject({ dryRun: true });
        expect((result.details as { due: number }).due).toBeGreaterThanOrEqual(2);
        expect((result.details as { heldBySubscription: number }).heldBySubscription).toBeGreaterThanOrEqual(1);
        expect(result.itemsActioned).toBe(0);
        expect(await Promise.all([census(GONE), farm(GONE), census(PAID), farm(PAID)])).toEqual(before);
        expect(await stored(goneFile)).toBe(true);
    });

    it('the diary copy takes every treatment of the period, whatever happened to its field', async () => {
        const data = await readDiary(GONE);
        expect(data.sprayLines.map((l) => l.targetNote)).toEqual(expect.arrayContaining(['Ръжда', 'Мана']));
        for (const gone of ['Оттеглено', 'Отдавна']) {
            expect(data.sprayLines.map((l) => l.targetNote)).not.toContain(gone);
        }
        expect(data.fields.map((f) => f.fieldNo)).toContain('Северен блок / Мана');
        // No heading says where these two were, so each row does.
        expect(data.fertilizeLines.map((l) => l.place)).toContain('Северен блок / Торена');
        expect(data.observations.find((o) => o.phenophase === 'В блока')?.place).toBe('Северен блок');
        expect(data.observations.filter((o) => !o.derived).length).toBeGreaterThanOrEqual(501);
        expect(data.profile.eik).toBe('000000000');
    });

    it('a diary that cannot be saved keeps the whole farm', async () => {
        // An envelope no key opens, as after a lost key.
        const [profile] = await db.$queryRaw<{ eik: string }[]>`SELECT "eik" FROM "FarmProfile" WHERE "tenantId" = ${GONE}`;
        await db.$executeRaw`UPDATE "FarmProfile" SET "eik" = ${`v2:${'A'.repeat(64)}`} WHERE "tenantId" = ${GONE}`;
        const before = await census(GONE);
        await sweep();
        expect(await farm(GONE)).toMatchObject({ erasedAt: null, erasureBlockedReason: 'DIARY_NOT_SAVED', erasureAttempts: 1 });
        expect(await census(GONE)).toEqual(before);
        expect(await stored(goneFile)).toBe(true);
        expect(await count('FarmDiaryArchive', 'erasedFarmId', GONE)).toBe(0);
        await db.$executeRaw`UPDATE "FarmProfile" SET "eik" = ${profile!.eik} WHERE "tenantId" = ${GONE}`;
    });

    it('a stored object that cannot be deleted keeps its row, and is found again', async () => {
        const provider = getProviderByName('local');
        const real = provider.delete.bind(provider);
        const spy = jest.spyOn(provider, 'delete').mockImplementation(async (key) => {
            if (key === goneFile) throw new Error('disk');
            return real(key);
        });
        try {
            await sweep();
        } finally {
            spy.mockRestore();
        }
        const t = await farm(GONE);
        expect(t).toMatchObject({ erasedAt: null, erasureAttempts: 2, erasureBlockedReason: 'STORAGE_DELETE_FAILED' });
        expect(await stored(goneFile)).toBe(true);
        expect(await count('FileRecord', 'tenantId', GONE)).toBe(1);
        // It did not hold up the rest of the farm.
        expect(await count('Parcel', 'tenantId', GONE)).toBe(0);
    });

    it('cannot be restored once begun', async () => {
        await expect(db.$executeRawUnsafe(`UPDATE "Tenant" SET "deletedAt" = NULL WHERE "id" = $1`, GONE))
            .rejects.toThrow(/Tenant_erasure_requires_deletion/);
    });

    it('the next run finishes it: no row in any table, no object, no name, no key', async () => {
        await sweep();
        const left = await census(GONE);
        expect(Object.entries(left).filter(([, n]) => n > 0)).toEqual([]);
        expect(await Promise.all([goneFile, orphan, farmLogoStorageKey(GONE)].map(stored))).toEqual([false, false, false]);

        const t = await farm(GONE);
        expect(t.erasedAt).not.toBeNull();
        expect(t).toMatchObject({
            name: 'erased', context: null, encryptedDek: null, previousEncryptedDek: null, organizationId: null,
            erasureBlockedReason: null,
        });
        expect(t.slug).not.toContain(GONE);
        // A request that still names the farm must not bring a key back.
        await expect(getTenantDek(GONE)).rejects.toThrow();
        expect((await farm(GONE)).encryptedDek).toBeNull();
    });

    it('keeps the diary: whole, encrypted, for three years from the deletion', async () => {
        // Raw: what is in the table is an envelope of the platform's key.
        const raw = await db.farmDiaryArchive.findUniqueOrThrow({ where: { erasedFarmId: GONE } });
        expect(raw.pdfBase64).toMatch(/^v1:/);
        expect(raw.farmName).toMatch(/^v1:/);
        expect(raw.treatmentCount).toBeGreaterThanOrEqual(2);
        expect(raw.observationCount).toBeGreaterThanOrEqual(501);
        const { deletedAt } = await farm(GONE);
        const until = new Date(deletedAt!);
        until.setUTCFullYear(until.getUTCFullYear() + 3);
        expect(raw.farmDeletedAt).toEqual(deletedAt);
        expect(raw.keepUntil).toEqual(until);
        const since = new Date(deletedAt!);
        since.setUTCFullYear(since.getUTCFullYear() - 3);
        expect(raw.periodFrom.toISOString()).toBe(`${since.toISOString().slice(0, 10)}T00:00:00.000Z`);

        // Printed on the first attempt, before anything went; the later run,
        // which saw a half-erased farm, did not replace it.
        expect((await listFarmDiaries()).find((d) => d.id === raw.id)).toMatchObject({ farmName: `name-${GONE}` });
        const { pdf } = await openFarmDiary(raw.id);
        expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
        expect(createHash('sha256').update(pdf).digest('hex')).toBe(raw.pdfSha256);
        if (process.env.KEEP_DIARY_PDF) writeFileSync(process.env.KEEP_DIARY_PDF, pdf);
        const opened = await db.platformAuditLog.findMany({ where: { scope: 'farm-erasure', action: 'FARM_DIARY_OPENED' } });
        expect(opened.filter((o) => JSON.stringify(o.detailsJson).includes(raw.id)).map((o) => o.detailsJson))
            .toEqual([{ archiveId: raw.id, tenantId: GONE }]);
    });

    it('leaves the other farm and the 29-day farm exactly as they were', async () => {
        for (const t of [LIVE, RECENT]) {
            const rows = await census(t);
            expect([t, Object.entries(rows).filter(([, n]) => n === 0)]).toEqual([t, []]);
            expect((await farm(t)).name).toBe(`name-${t}`);
            expect((await farm(t)).erasureStartedAt).toBeNull();
        }
        expect(await stored(liveFile)).toBe(true);
    });

    it('holds back a farm with a live subscription, and says why', async () => {
        expect(await farm(PAID)).toMatchObject({
            erasedAt: null, erasureStartedAt: null, erasureBlockedReason: 'ACTIVE_SUBSCRIPTION', name: `name-${PAID}`,
        });
    });

    it('the counterparty still reads the conversation; the farm\'s contact and text are gone', async () => {
        const sold = await db.exchangeListing.findUniqueOrThrow({
            where: { id: listing.sold! }, include: { threads: true, inquiries: true },
        });
        expect(sold).toMatchObject({
            status: 'WITHDRAWN', description: null, sellerDisplayName: null, sellerContact: null, commodity: 'wheat',
        });
        expect(sold.threads[0]!.closedAt).not.toBeNull();
        // The other farm's own words are not this farm's to clear.
        expect(sold.inquiries[0]).toMatchObject({ message: 'hello', inquirerContact: '+359111' });
        const bodies = await appPrisma.exchangeMessage.findMany({ where: { threadId: sold.threads[0]!.id } });
        expect(bodies.map((m) => m.body).sort()).toEqual(['from the buyer', 'from the seller']);

        const bought = await db.exchangeInquiry.findFirstOrThrow({ where: { listingId: listing.bought! } });
        expect(bought).toMatchObject({ message: 'hello', inquirerContact: null });
        expect(await db.exchangeListing.findUnique({ where: { id: listing.bought! } }))
            .toMatchObject({ status: 'ACTIVE', sellerContact: '+359000' });
        // Nobody else was in this one.
        expect(await count('ExchangeListing', 'id', listing.unanswered!)).toBe(0);
    });

    it('a member of another farm stays signed in there; only this farm\'s own SSO session ends', async () => {
        const plain = await db.userSession.findUniqueOrThrow({ where: { id: `s-plain-${SFX}` } });
        expect(plain).toMatchObject({ revokedAt: null, tenantId: null });
        expect(await db.nativeRefreshToken.findUniqueOrThrow({ where: { id: `rt-${SFX}` } }))
            .toMatchObject({ revokedAt: null, tenantId: null });
        const sso = await db.userSession.findUniqueOrThrow({ where: { id: `s-sso-${SFX}` } });
        expect(sso.revokedAt).not.toBeNull();
        expect(sso.ssoTenantId).toBe(GONE);
    });

    it('a public post stops naming the farm, and a DSA notice is kept', async () => {
        const post = await db.channelPost.findFirstOrThrow({ where: { authorUserId: user } });
        expect(post).toMatchObject({ body: 'a public post', authorTenantId: null });
        expect(await count('ContentReport', 'subjectId', listing.unanswered!)).toBe(1);
    });

    it('records the erasure once, by id and counts, in a chain that verifies', async () => {
        const entries = await db.platformAuditLog.findMany({ where: { scope: 'farm-erasure' } });
        // Opening its diary names the farm too, and is not an erasure.
        const mine = entries.filter((e) => e.action !== 'FARM_DIARY_OPENED' && JSON.stringify(e.detailsJson).includes(GONE));
        expect(mine).toHaveLength(1);
        expect(mine[0]!.action).toBe('FARM_ERASED');
        expect(mine[0]!.detailsJson).toMatchObject({ diaryKept: true });
        expect(JSON.stringify(mine[0]!.detailsJson)).not.toContain('name-');
        expect(await verifyPlatformChain('farm-erasure')).toMatchObject({ intact: true });
    });

    it('a rerun is a no-op', async () => {
        const before = await farm(GONE);
        expect(await eraseFarm(GONE)).toEqual({ applied: false, deleted: {}, objects: 0 });
        await sweep();
        expect(await farm(GONE)).toEqual(before);
        expect(await db.platformAuditLog.count({ where: { scope: 'farm-erasure', action: 'FARM_ERASED', detailsJson: { path: ['tenantId'], equals: GONE } } }))
            .toBe(1);
    });

    it('a farm restored inside the 30 days is not erased, and a failing one goes behind the others', async () => {
        await makeFarm(RESTORED, 31);
        await makeFarm(STUCK, 60);
        await db.$executeRawUnsafe(`UPDATE "Tenant" SET "erasureAttempts" = 3 WHERE "id" = $1`, STUCK);
        const order = (await findFarmsDueForErasure(new Date(), 1000)).filter((t) => [STUCK, RESTORED].includes(t));
        // Deleted earlier, yet behind the one that never failed.
        expect(order).toEqual([RESTORED, STUCK]);
        await db.$executeRawUnsafe(`UPDATE "Tenant" SET "deletedAt" = NULL WHERE "id" = $1`, RESTORED);
        expect((await eraseFarm(RESTORED)).applied).toBe(false);
        expect(await farm(RESTORED)).toMatchObject({ name: `name-${RESTORED}`, erasureStartedAt: null });
    });

    it('the diary goes when its years are over, even with the erasure switched off', async () => {
        const { keepUntil } = await db.farmDiaryArchive.findUniqueOrThrow({ where: { erasedFarmId: GONE } });
        await deleteExpiredFarmDiaries(new Date(keepUntil.getTime() - 1000));
        expect(await count('FarmDiaryArchive', 'erasedFarmId', GONE)).toBe(1);
        await db.farmDiaryArchive.update({ where: { erasedFarmId: GONE }, data: { keepUntil: daysAgo(1) } });
        mockFlag.mockResolvedValue(false);
        expect((await sweep()).result.details).toMatchObject({ dryRun: true, diariesExpired: 1 });
        expect(await count('FarmDiaryArchive', 'erasedFarmId', GONE)).toBe(0);
    });

    describe('the four triggers open for this and nothing else', () => {
        const entry = (tenantId: string) => db.auditLog.findFirstOrThrow({ where: { tenantId }, select: { id: true } });
        const tryDelete = (setting: string, tenantId: string, sql = 'DELETE FROM "AuditLog"') => db.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT set_config('app.farm_erasure_tenant_id', ${setting}, true)`;
            return tx.$executeRawUnsafe(`${sql} WHERE "tenantId" = $1`, tenantId);
        });

        it.each([
            ['a farm that is not deleted', LIVE, LIVE],
            ['a farm deleted 29 days ago', RECENT, RECENT],
            ['a farm the setting does not name', GONE, LIVE],
        ])('refuses %s', async (_what, setting, target) => {
            await entry(target);
            await expect(tryDelete(setting, target)).rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);
        });

        it('refuses until the erasure has begun, then allows DELETE and still refuses UPDATE', async () => {
            await seedFarmRows(db, ['AuditLog', 'TenantMembership'], { tenantId: STUCK, userId: user });
            await expect(tryDelete(STUCK, STUCK)).rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);
            await db.$executeRawUnsafe(`UPDATE "Tenant" SET "erasureStartedAt" = NOW() WHERE "id" = $1`, STUCK);
            await expect(tryDelete(STUCK, STUCK, `UPDATE "AuditLog" SET "entity" = 'x'`))
                .rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);
            expect(await tryDelete(STUCK, STUCK)).toBe(1);
        });
    });
});
