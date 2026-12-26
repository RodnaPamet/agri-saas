/**
 * Every create that takes an `Idempotency-Key` runs once for one key (#3896):
 * a re-send answers with the record the first send made, and the same key with
 * another body is refused.
 *
 * Executed against a real database: the guarantee is a lock, a lookup and a
 * unique index together, and a structural test would pass with any one missing.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { createAgriEvent } from '@/app-layer/usecases/agri-events';
import { createArticle } from '@/app-layer/usecases/knowledge';
import { createPromotion } from '@/app-layer/usecases/promotion-admin';
import { createListing } from '@/app-layer/usecases/exchange';
import { createAsset } from '@/app-layer/usecases/asset';
import { createAssetMaintenance } from '@/app-layer/usecases/asset-maintenance';
import { createLandOwner, deleteLandOwner } from '@/app-layer/usecases/land-owners';
import { createLandProperty } from '@/app-layer/usecases/land-properties';
import { createParcelLease } from '@/app-layer/usecases/parcel-lease';
import { createParcelCropSeason } from '@/app-layer/usecases/parcel-history';
import { createFarmMarker } from '@/app-layer/usecases/farm-markers';
import { createLandscapeFeature } from '@/app-layer/usecases/landscape-features';
import { saveTaskTemplate } from '@/app-layer/usecases/task-templates';
import { createEpordNotice } from '@/app-layer/usecases/epord-notices';
import { createLocation } from '@/app-layer/usecases/location';
import { createParcel } from '@/app-layer/usecases/parcel';
import { createBin } from '@/app-layer/usecases/grain-bin';
import {
    createCropPlan,
    createCropType,
    createCropVariety,
    createSeason,
} from '@/app-layer/usecases/crop-planning';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = `once-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;
const OTHER_ID = `o-${TAG}`;
const newKey = () => `k-${randomUUID()}`;
const ids = { user: '', location: '', parcel: '', asset: '', cropType: '', season: '' };

const ctx = (tenantId = TENANT_ID) =>
    makeRequestContext('OWNER', { userId: ids.user, tenantId, tenantSlug: tenantId });
const square = (w: number, s: number) => ({
    type: 'Polygon' as const,
    coordinates: [[[w, s], [w + 0.004, s], [w + 0.004, s + 0.004], [w, s + 0.004], [w, s]]],
});

const NOW = new Date('2026-12-20T10:00:00Z');
const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
let blocksUp = true;
const blockDeps = {
    now: NOW,
    fetchBlocks: (async () => {
        if (!blocksUp) throw new Error('source is down');
        return {
            year: 2025,
            truncated: false,
            features: [{ id: '20898-149-1', usage: null, usageCode: null, geometry: square(24.6, 43.4) }],
        };
    }) as never,
};

/** One row per create: send `text` under `key`; count what is stored. */
interface Case {
    name: string;
    send: (key: string | null, text: string) => Promise<unknown>;
    count: () => Promise<number>;
}
const where = { tenantId: TENANT_ID };
const CASES: Case[] = [
    {
        name: 'article',
        send: (key, text) => createArticle(ctx(), { title: text, content: 'Сеем от 1 октомври.' }, key),
        count: () => prisma.knowledgeArticle.count({ where }),
    },
    // The two below belong to no farm; the key is kept by the platform farm that sent it.
    {
        name: 'promotion',
        send: (key, text) => createPromotion(ctx(), { companyName: `Фирма ${TAG}`, title: text, category: 'seeds' }, key),
        count: () => prisma.promotion.count({ where: { company: { name: `Фирма ${TAG}` } } }),
    },
    {
        name: 'event',
        send: (key, text) => createAgriEvent(
            { title: text, category: 'fair', startsAt: new Date('2027-02-24T07:30:00Z'), place: TAG },
            { actor: { kind: 'user', userId: ids.user }, requestId: 'r' },
            { ctx: ctx(), key },
        ),
        count: () => prisma.agriEvent.count({ where: { place: TAG } }),
    },
    {
        name: 'exchange listing',
        send: (key, text) => createListing(ctx(), {
            side: 'SELL', kind: 'CULTURE', commodity: 'wheat', quantityTonnes: 10, regionCode: 'BG-16', description: text,
        }, key),
        count: () => prisma.exchangeListing.count({ where: { sellerTenantId: TENANT_ID } }),
    },
    {
        name: 'machine',
        send: (key, text) => createAsset(ctx(), { name: text, type: 'TRACTOR' }, key),
        count: () => prisma.asset.count({ where }),
    },
    {
        name: 'machine maintenance',
        send: (key, text) => createAssetMaintenance(ctx(), ids.asset, { kind: 'REPAIR', description: text }, key),
        count: () => prisma.assetMaintenance.count({ where }),
    },
    {
        name: 'land owner',
        send: (key, text) => createLandOwner(ctx(), { fullName: text }, key),
        count: () => prisma.landOwner.count({ where }),
    },
    {
        name: 'property',
        send: (key, text) => createLandProperty(ctx(), { cadastralId: '20898.149.1', locality: text }, key),
        count: () => prisma.landProperty.count({ where }),
    },
    {
        name: 'lease',
        send: (key, text) => createParcelLease(ctx(), ids.parcel, { lessorName: text, kind: 'ARENDA' }, key),
        count: () => prisma.parcelLease.count({ where }),
    },
    {
        name: 'crop season on a parcel',
        send: (key, text) => createParcelCropSeason(ctx(), {
            parcelId: ids.parcel, year: 2024, cropType: 'Пшеница', sownAt: new Date('2023-10-10'), notes: text,
        }, key),
        count: () => prisma.parcelCropSeason.count({ where }),
    },
    {
        name: 'map marker',
        send: (key, text) => createFarmMarker(ctx(), { lat: 43.4, lon: 24.6, note: text }, key),
        count: () => prisma.farmMarker.count({ where }),
    },
    {
        name: 'drawn landscape feature',
        // Another kind is another request; the outline is the same one.
        send: (key, text) => createLandscapeFeature(
            ctx(), ids.parcel, text === 'Втори' ? 'HEDGEROW' : 'TREE_GROUP', square(24.6, 43.4), key,
        ),
        count: () => prisma.landscapeFeature.count({ where }),
    },
    {
        name: 'task template',
        send: (key, text) => saveTaskTemplate(ctx(), { title: text, farmTaskType: 'OTHER' }, key),
        count: () => prisma.taskTemplate.count({ where }),
    },
    {
        name: "beekeepers' notice",
        send: (key, text) => createEpordNotice(ctx(), {
            startAt: hours(100), endAt: hours(104), parcelIds: [ids.parcel], products: [{ productName: text, dosePerDka: 1 }],
        }, blockDeps, key),
        count: () => prisma.epordNotice.count({ where }),
    },
    {
        name: 'location',
        send: (key, text) => createLocation(ctx(), { name: text }, key),
        count: () => prisma.location.count({ where }),
    },
    {
        name: 'parcel',
        send: (key, text) => createParcel(ctx(), ids.location, { name: text, geometry: square(24.7, 43.5) }, key),
        count: () => prisma.parcel.count({ where }),
    },
    {
        name: 'bin',
        send: (key, text) => createBin(ctx(), { name: text, capacityTonnes: 100 }, key),
        count: () => prisma.location.count({ where }),
    },
    {
        name: 'crop',
        send: (key, text) => createCropType(ctx(), { name: text }, key),
        count: () => prisma.cropType.count({ where }),
    },
    {
        name: 'variety',
        send: (key, text) => createCropVariety(ctx(), { cropTypeId: ids.cropType, name: text }, key),
        count: () => prisma.cropVariety.count({ where }),
    },
    {
        name: 'season',
        send: (key, text) => createSeason(ctx(), { name: text, startDate: '2026-01-01', endDate: '2026-12-31' }, key),
        count: () => prisma.season.count({ where }),
    },
    {
        name: 'crop plan',
        send: (key, text) => createCropPlan(ctx(), {
            seasonId: ids.season, cropTypeId: ids.cropType, name: text, firstSowDate: '2026-03-01',
        }, key),
        count: () => prisma.cropPlan.count({ where }),
    },
];

const REUSED = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };
const wire = (answer: unknown) => JSON.parse(JSON.stringify(answer));

describe('create once — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(new Set(CASES.map((c) => c.name)).size).toBe(CASES.length);
    });
});

describeFn('a create runs once per Idempotency-Key', () => {
    beforeAll(async () => {
        await prisma.$connect();
        const email = `${TAG}@example.test`;
        ids.user = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
        for (const id of [TENANT_ID, OTHER_ID]) {
            await prisma.tenant.create({ data: { id, name: id, slug: id } });
            await prisma.tenantMembership.create({
                data: { tenantId: id, userId: ids.user, role: Role.OWNER, status: MembershipStatus.ACTIVE },
            });
        }
        ids.location = (await createLocation(ctx(), { name: 'Блок 1' })).id;
        ids.parcel = (await createParcel(ctx(), ids.location, { name: 'Парцел 1', geometry: square(24.6, 43.4) })).id;
        ids.asset = (await createAsset(ctx(), { name: 'Трактор', type: 'TRACTOR' })).id;
        ids.cropType = (await createCropType(ctx(), { name: 'Синтетична култура' })).id;
        ids.season = (await createSeason(ctx(), { name: 'Сезон', startDate: '2025-01-01', endDate: '2025-12-31' })).id;
    });

    afterAll(async () => {
        // These two are everybody's, so no farm's clean-up would take them.
        await prisma.agriEvent.deleteMany({ where: { place: TAG } });
        await prisma.promotion.deleteMany({ where: { company: { name: `Фирма ${TAG}` } } });
        await prisma.company.deleteMany({ where: { name: `Фирма ${TAG}` } });
        await prisma.$disconnect();
    });

    describe.each(CASES)('$name', ({ send, count }) => {
        it('answers a re-send with the first record, and refuses the key for another body', async () => {
            const key = newKey();
            const before = await count();

            const first = await send(key, 'Първи');
            const again = await send(key, 'Първи');
            expect(wire(again)).toEqual(wire(first));
            expect(await count()).toBe(before + 1);

            await expect(send(key, 'Втори')).rejects.toMatchObject(REUSED);
            expect(await count()).toBe(before + 1);
        });
    });

    it('two sends at the same moment make one record', async () => {
        const key = newKey();
        const answers = await Promise.all([1, 2, 3].map(() => createLandOwner(ctx(), { fullName: 'Едновременно' }, key)));
        expect(new Set(answers.map((a) => a.id)).size).toBe(1);
    });

    it('one key on two different creates is refused, not answered with the wrong record', async () => {
        const key = newKey();
        await createLandOwner(ctx(), { fullName: 'Собственик' }, key);
        await expect(createLocation(ctx(), { name: 'Блок' }, key)).rejects.toMatchObject(REUSED);
    });

    it('a deleted record is neither answered nor made again', async () => {
        const key = newKey();
        const { id } = await createLandOwner(ctx(), { fullName: 'Изтрит' }, key);
        await deleteLandOwner(ctx(), id);
        await expect(createLandOwner(ctx(), { fullName: 'Изтрит' }, key)).rejects.toMatchObject(REUSED);
    });

    it('two farms may use the same key', async () => {
        const key = newKey();
        const mine = await createLandOwner(ctx(), { fullName: 'Общ ключ' }, key);
        const theirs = await createLandOwner(ctx(OTHER_ID), { fullName: 'Общ ключ' }, key);
        expect(theirs.id).not.toBe(mine.id);
    });

    it('a create that fails does not use up its key', async () => {
        const key = newKey();
        const lease = { lessorName: 'Опит', kind: 'ARENDA' as const };
        await expect(createParcelLease(ctx(), 'no-such-parcel', lease, key)).rejects.toThrow();
        await expect(createParcelLease(ctx(), ids.parcel, lease, key)).resolves.toMatchObject({ id: expect.any(String) });
    });

    it("a repeated beekeepers' notice is answered when the block source is down and the window has closed", async () => {
        const key = newKey();
        const input = { startAt: hours(90), endAt: hours(92), parcelIds: [ids.parcel], products: [{ productName: 'Тест', dosePerDka: 1 }] };
        const first = await createEpordNotice(ctx(), input, blockDeps, key);
        blocksUp = false;
        try {
            const late = { ...blockDeps, now: new Date(hours(80)) };
            await expect(createEpordNotice(ctx(), input, late, key)).resolves.toMatchObject({ id: first.id });
        } finally {
            blocksUp = true;
        }
    });

    it('forgets keys older than 90 days, and only this farm’s', async () => {
        const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
        const row = (tenantId: string) => ({ tenantId, key: 'old-key', digest: 'd', recordId: 'r', createdAt: old });
        await prisma.idempotentRequest.createMany({ data: [row(TENANT_ID), row(OTHER_ID)] });
        await createLandOwner(ctx(), { fullName: 'Чистене' }, newKey());
        const left = await prisma.idempotentRequest.findMany({
            where: { key: 'old-key', tenantId: { in: [TENANT_ID, OTHER_ID] } },
            select: { tenantId: true },
        });
        expect(left).toEqual([{ tenantId: OTHER_ID }]);
    });
});
