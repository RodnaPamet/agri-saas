/**
 * Deleting public-page images nothing uses, 30 days on (#3806), on a real
 * Postgres with real stored bytes.
 */
const mockFlag = jest.fn<Promise<boolean>, [string, string | null]>();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => mockFlag(key, userId),
}));

import { createHash, randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import { purgeSoftDeletedOlderThan } from '@/app-layer/jobs/data-lifecycle';
import { runFarmMediaRetention } from '@/app-layer/jobs/farm-media-retention';
import { updateFarmBrand } from '@/app-layer/usecases/public-farm-profile';
import { hashForLookup } from '@/lib/security/encryption';
import { buildTenantObjectKey, getProviderByName } from '@/lib/storage';

import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE, DB_URL } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `fmr-${randomUUID().slice(0, 8)}`;
const user = `u-${TAG}`;
const farms: string[] = [];
const handles: string[] = [];

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const storage = getProviderByName('local');
const stored = (key: string) => storage.head(key).then(() => true, () => false);
const row = (id: string) => db.fileRecord.findUnique({ where: { id } });
const kept = async (f: { id: string; key: string }) => (await row(f.id))?.status === 'STORED' && (await stored(f.key));
const gone = async (f: { id: string; key: string }) => (await row(f.id)) === null && !(await stored(f.key));
const ctxFor = (tenantId: string) => makeRequestContext('ADMIN', { tenantId, userId: user, tenantSlug: tenantId });
const enforce = () => { mockFlag.mockResolvedValue(true); return runFarmMediaRetention(); };

async function aFarm() {
    const tenantId = `t-${TAG}-${farms.length}`;
    farms.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: 'Стопанство Пример', slug: tenantId } });
    await db.tenantMembership.create({ data: { tenantId, userId: user, role: 'ADMIN', status: 'ACTIVE' } });
    return tenantId;
}

/** A stored image, uploaded a year ago, unused for `unusedDays` (null: not dated yet). */
async function anImage(
    tenantId: string, bytes: string, unusedDays: number | null,
    extra: { derivedFromSha256?: string; pathKey?: string } = {},
) {
    const body = Buffer.from(bytes);
    const hash = createHash('sha256').update(body).digest('hex');
    const key = extra.pathKey ?? buildTenantObjectKey(tenantId, 'farm-media', 'photo.jpg');
    if (!extra.pathKey) await storage.write(key, body, { mimeType: 'image/jpeg' });
    const { id } = await db.fileRecord.create({
        data: {
            tenantId, pathKey: key, originalName: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: body.length,
            sha256: hash, status: 'STORED', scanStatus: 'CLEAN', storageProvider: 'local', domain: 'farm-media',
            uploadedByUserId: user, createdAt: daysAgo(365),
            unusedSince: unusedDays === null ? null : daysAgo(unusedDays),
            derivedFromSha256: extra.derivedFromSha256,
        },
    });
    return { id, key, hash };
}

const useLogo = (tenantId: string, hash: string | null) => db.farmBrand.upsert({
    where: { tenantId }, create: { tenantId, logoMediaHash: hash }, update: { logoMediaHash: hash },
});

describeFn('farm-media-retention', () => {
    beforeAll(async () => {
        const email = `${TAG}@example.test`;
        await db.user.create({ data: { id: user, email, emailHash: hashForLookup(email) } });
    }, 60_000);

    beforeEach(() => mockFlag.mockReset().mockResolvedValue(false));

    afterAll(async () => {
        await db.publicFarmProfile.deleteMany({ where: { handle: { in: handles } } });
        await db.logEntryFile.deleteMany({ where: { tenantId: { in: farms } } });
        await db.fileRecord.deleteMany({ where: { tenantId: { in: farms } } });
        await db.farmBrand.deleteMany({ where: { tenantId: { in: farms } } });
        await db.$disconnect();
    });

    it('deletes an image unused for 31 days with its thumbnail, rows and bytes, and leaves an audit row', async () => {
        const farm = await aFarm();
        const old = await anImage(farm, `old-${TAG}`, 31);
        const thumb = await anImage(farm, `old-thumb-${TAG}`, 31, { derivedFromSha256: old.hash });
        const recent = await anImage(farm, `recent-${TAG}`, 29);

        const { result } = await enforce();

        expect(await gone(old)).toBe(true);
        expect(await gone(thumb)).toBe(true);
        expect(await kept(recent)).toBe(true);
        expect(result.itemsActioned).toBeGreaterThanOrEqual(2);
        const audit = await db.auditLog.findMany({ where: { tenantId: farm, action: 'DELETE', entity: 'FileRecord' } });
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({ actorType: 'SYSTEM', userId: null });
    });

    it('counts and dates in a dry run, and deletes nothing', async () => {
        const farm = await aFarm();
        const old = await anImage(farm, `dry-${TAG}`, 400);
        const fresh = await anImage(farm, `dry-fresh-${TAG}`, null);

        const { result } = await runFarmMediaRetention();

        expect(mockFlag).toHaveBeenCalledWith('farms.unused-media-deletion', null);
        expect(result.details).toMatchObject({ dryRun: true, deleted: 0, marked: 0 });
        expect(result.details!.due).toBeGreaterThanOrEqual(1);
        expect(result.details!.dueBytes).toBeGreaterThan(0);
        expect(await kept(old)).toBe(true);
        expect((await row(fresh.id))!.unusedSince).not.toBeNull();

        // A payload can force a dry run while the flag is on.
        mockFlag.mockResolvedValue(true);
        await runFarmMediaRetention({ dryRun: true });
        expect(await kept(old)).toBe(true);

        // Control: the same image goes once nothing holds the run back.
        await enforce();
        expect(await gone(old)).toBe(true);
    });

    it('keeps what a farm uses, however old, published or not', async () => {
        const farm = await aFarm();
        const logo = await anImage(farm, `logo-${TAG}`, null);
        const thumb = await anImage(farm, `logo-thumb-${TAG}`, null, { derivedFromSha256: logo.hash });
        const photo = await anImage(farm, `photo-${TAG}`, null);
        await useLogo(farm, logo.hash);
        await db.farmBrand.update({ where: { tenantId: farm }, data: { photoMediaHashes: [photo.hash] } });

        await enforce();

        for (const f of [logo, thumb, photo]) {
            expect(await kept(f)).toBe(true);
            expect((await row(f.id))!.unusedSince).toBeNull();
        }
    });

    it('gives a year-old logo replaced yesterday its own 30 days', async () => {
        const farm = await aFarm();
        const logo = await anImage(farm, `replaced-${TAG}`, null);
        await useLogo(farm, logo.hash);
        await enforce();
        await useLogo(farm, null);

        await enforce();

        expect(await kept(logo)).toBe(true);
        expect((await row(logo.id))!.unusedSince!.getTime()).toBeGreaterThan(daysAgo(1).getTime());
    });

    it('clears the date of an image used again, by the run and by the save itself', async () => {
        const farm = await aFarm();
        const [a, b] = [await anImage(farm, `again-a-${TAG}`, 45), await anImage(farm, `again-b-${TAG}`, 45)];
        const thumb = await anImage(farm, `again-b-thumb-${TAG}`, 45, { derivedFromSha256: b.hash });
        await useLogo(farm, a.hash);

        // Back on the page for less than a day: no nightly run sees it there.
        await updateFarmBrand(ctxFor(farm), { logoMediaHash: b.hash });
        expect((await row(b.id))!.unusedSince).toBeNull();
        expect((await row(thumb.id))!.unusedSince).toBeNull();
        await updateFarmBrand(ctxFor(farm), { logoMediaHash: a.hash });

        await enforce();

        for (const f of [a, b, thumb]) expect(await kept(f)).toBe(true);
        expect((await row(a.id))!.unusedSince).toBeNull();
    });

    it('waits for a save in progress and keeps the image it uses', async () => {
        const farm = await aFarm();
        const img = await anImage(farm, `race-${TAG}`, 40);
        let run: Promise<unknown> = Promise.resolve();
        // What `updateFarmBrand` does, held open while the job runs.
        await db.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`storage:${farm}`}))`;
            await tx.farmBrand.create({ data: { tenantId: farm, logoMediaHash: img.hash } });
            run = enforce();
            const waiting = async () => (await db.$queryRaw<{ n: bigint }[]>`
                SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0]!.n > BigInt(0);
            for (let i = 0; i < 100 && !(await waiting()); i += 1) await new Promise((r) => setTimeout(r, 50));
            expect(await waiting()).toBe(true);
        }, { timeout: 20_000 });
        await run;
        expect(await kept(img)).toBe(true);
    }, 30_000);

    it('refuses to put a deleted image back on the page', async () => {
        const farm = await aFarm();
        const img = await anImage(farm, `late-${TAG}`, 40);
        await enforce();
        await expect(updateFarmBrand(ctxFor(farm), { logoMediaHash: img.hash }))
            .rejects.toMatchObject({ code: 'FARM_MEDIA_NOT_PUBLISHABLE' });
    });

    it('leaves another copy of the same picture alone, in this farm and in another', async () => {
        const [mine, theirs, third] = [await aFarm(), await aFarm(), await aFarm()];
        const same = `same-${TAG}`;
        const first = await anImage(mine, same, 40);
        const theirCopy = await anImage(theirs, same, null);
        const untouched = await anImage(third, `third-${TAG}`, 10);
        await useLogo(theirs, theirCopy.hash);

        await enforce();

        expect(await gone(first)).toBe(true);
        expect(await kept(theirCopy)).toBe(true);
        expect(await kept(untouched)).toBe(true);

        // Two uploads of one picture in the farm that uses it: both stay.
        const again = await anImage(theirs, same, 40);
        await enforce();
        expect(await kept(again)).toBe(true);
    });

    it('keeps a picture any published page shows, whoever holds the copy', async () => {
        const farm = await aFarm();
        const [logo, photo] = [await anImage(farm, `pub-a-${TAG}`, 40), await anImage(farm, `pub-b-${TAG}`, 40)];
        const handle = `p${randomUUID().slice(0, 8)}`;
        handles.push(handle);
        await db.publicFarmProfile.create({
            data: {
                handle, displayName: 'Друго стопанство', displayNameLatin: 'Drugo stopanstvo',
                logoMediaHash: logo.hash, photoMediaHashes: [photo.hash], projectedAt: new Date(),
            },
        });
        await enforce();
        expect(await kept(logo)).toBe(true);
        expect(await kept(photo)).toBe(true);
    });

    it('keeps a file a journal entry names by id', async () => {
        const farm = await aFarm();
        const img = await anImage(farm, `journal-${TAG}`, 40);
        const entry = await db.logEntry.create({
            data: { tenantId: farm, type: 'OBSERVATION', status: 'DONE', createdByUserId: user, occurredAt: new Date(), title: 'Т' },
        });
        await db.logEntryFile.create({ data: { tenantId: farm, logEntryId: entry.id, fileRecordId: img.id } });
        await enforce();
        expect(await kept(img)).toBe(true);
    });

    it('holds a farm\'s images while its page is reported or removed', async () => {
        const [reported, removed] = [await aFarm(), await aFarm()];
        const [a, b] = [await anImage(reported, `rep-${TAG}`, 40), await anImage(removed, `rem-${TAG}`, 40)];
        const brand = await useLogo(reported, null);
        await useLogo(removed, null);
        await db.farmBrand.update({ where: { tenantId: removed }, data: { removedByModerationAt: new Date() } });
        const report = await db.contentReport.create({
            data: { subjectKind: 'PROFILE', subjectId: 'primer', reasonCode: 'OTHER', status: 'RECEIVED' },
        });
        await db.reportSnapshot.create({
            data: { reportId: report.id, subjectKind: 'PROFILE', subjectId: 'primer', body: 'x', resolvedSubjectId: brand.id },
        });

        const { result } = await enforce();
        expect(await kept(a)).toBe(true);
        expect(await kept(b)).toBe(true);
        expect(result.details!.held).toBeGreaterThanOrEqual(2);

        // Decided, and restored: nothing holds them any more.
        await db.contentReport.update({ where: { id: report.id }, data: { status: 'REJECTED' } });
        await db.farmBrand.update({ where: { tenantId: removed }, data: { removedByModerationAt: null } });
        await enforce();
        expect(await gone(a)).toBe(true);
        expect(await gone(b)).toBe(true);
        await db.reportSnapshot.deleteMany({ where: { reportId: report.id } });
        await db.contentReport.delete({ where: { id: report.id } });
    });

    it('goes past a file it cannot delete, and keeps the row that says where it is', async () => {
        const farm = await aFarm();
        const bad = await anImage(farm, `bad-${TAG}`, 90, { pathKey: `tenants/someone-else/farm-media/${TAG}.jpg` });
        const good = await anImage(farm, `good-${TAG}`, 40);

        const { result } = await enforce();

        expect(await gone(good)).toBe(true);
        expect((await row(bad.id))!.status).toBe('DELETED');
        expect(result.details).toMatchObject({ failed: 1 });
        expect(result.success).toBe(true);

        // Tried again once the cause is gone.
        await db.fileRecord.update({ where: { id: bad.id }, data: { pathKey: buildTenantObjectKey(farm, 'farm-media', 'p.jpg') } });
        await enforce();
        expect(await row(bad.id)).toBeNull();
    });

    it('is the only job that deletes the row of an image whose bytes are still stored', async () => {
        const farm = await aFarm();
        const img = await anImage(farm, `stuck-${TAG}`, 40);
        const refuse = jest.spyOn(storage, 'delete').mockRejectedValue(new Error('storage down'));
        try {
            await enforce();
            expect(refuse).toHaveBeenCalledWith(img.key);
        } finally {
            refuse.mockRestore();
        }
        expect((await row(img.id))!.status).toBe('DELETED');
        const other = await anImage(farm, `other-${TAG}`, null);
        await db.fileRecord.update({ where: { id: other.id }, data: { domain: 'evidence', deletedAt: new Date() } });

        // Deletion is off for longer than the 90 days of the general cleanup.
        await purgeSoftDeletedOlderThan({ tenantId: farm, now: daysAgo(-91) });

        expect(await row(other.id)).toBeNull(); // control: the cleanup did run
        expect(await row(img.id)).not.toBeNull();
        await enforce();
        expect(await gone(img)).toBe(true);
    });

    it('takes at most `limit` images a run, the longest unused first', async () => {
        const farm = await aFarm();
        const [older, newer] = [await anImage(farm, `lim-a-${TAG}`, 5000), await anImage(farm, `lim-b-${TAG}`, 4000)];
        mockFlag.mockResolvedValue(true);
        await runFarmMediaRetention({ limit: 1 });
        expect(await gone(older)).toBe(true);
        expect(await kept(newer)).toBe(true);
    });

    it('touches no file outside the public-page domain', async () => {
        const farm = await aFarm();
        const f = await anImage(farm, `evidence-${TAG}`, 400);
        await db.fileRecord.update({ where: { id: f.id }, data: { domain: 'evidence' } });
        await enforce();
        expect(await kept(f)).toBe(true);
    });
});
