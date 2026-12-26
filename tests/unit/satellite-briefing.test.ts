/**
 * Unit tests for the AI field-briefing usecase (`getFieldBriefing`).
 *
 * The usecase is a thin, fail-safe orchestrator: it assembles per-field
 * context (crop/area + today's satellite NDVI/NDMI when GEE is configured)
 * plus season/activity signals, hands it to `generateFieldBriefing`
 * (Claude Haiku), and caches a successful result. These tests mock every
 * seam and assert the three load-bearing branches:
 *   1. AI not configured  → aiConfigured:false, briefing:null, no LLM call.
 *   2. AI + GEE configured → per-field satellite means fetched,
 *      satelliteAvailable:true, briefing returned.
 *   3. AI on, GEE off      → no satellite calls, still briefs from records.
 */

jest.mock('@/app-layer/policies/common', () => ({
    assertCanRead: jest.fn(),
    assertNotWithheld: jest.fn(),
}));
jest.mock('@/app-layer/usecases/location', () => ({
    listLocations: jest.fn(),
    listLocationParcels: jest.fn(),
}));
jest.mock('@/app-layer/usecases/farm-task', () => ({
    listMyFarmTasks: jest.fn(),
}));
jest.mock('@/app-layer/usecases/journal', () => ({
    listLogEntries: jest.fn(),
}));
jest.mock('@/app-layer/usecases/season-recap', () => ({
    getSeasonRecap: jest.fn(),
}));
jest.mock('@/app-layer/ai/field-briefing', () => ({
    generateFieldBriefing: jest.fn(),
    isFieldBriefingConfigured: jest.fn(),
}));
jest.mock('@/app-layer/ai/rag/retrieve', () => ({
    retrieve: jest.fn(),
}));
// Our own Sentinel-2 pipeline (#3594), one read per block.
jest.mock('@/app-layer/usecases/block-imagery', () => ({
    readBlockIndexMeans: jest.fn(),
}));
jest.mock('@/lib/redis', () => ({
    getRedis: jest.fn(() => mockRedis),
    getCacheRedis: jest.fn(() => mockRedis),
}));
let mockRedis: unknown = null;
jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), info: jest.fn() },
}));

import RedisMock from 'ioredis-mock';

import { getFieldBriefing } from '@/app-layer/usecases/satellite-briefing';
import { makeRequestContext } from '../helpers/make-context';
import { runWithRequestContext } from '@/lib/observability/context';
import { listLocations, listLocationParcels } from '@/app-layer/usecases/location';
import { listMyFarmTasks } from '@/app-layer/usecases/farm-task';
import { listLogEntries } from '@/app-layer/usecases/journal';
import { getSeasonRecap } from '@/app-layer/usecases/season-recap';
import { generateFieldBriefing, isFieldBriefingConfigured } from '@/app-layer/ai/field-briefing';
import { readBlockIndexMeans } from '@/app-layer/usecases/block-imagery';
import { retrieve } from '@/app-layer/ai/rag/retrieve';

const mocks = {
    listLocations: jest.mocked(listLocations),
    listLocationParcels: jest.mocked(listLocationParcels),
    listMyFarmTasks: jest.mocked(listMyFarmTasks),
    listLogEntries: jest.mocked(listLogEntries),
    getSeasonRecap: jest.mocked(getSeasonRecap),
    generateFieldBriefing: jest.mocked(generateFieldBriefing),
    isFieldBriefingConfigured: jest.mocked(isFieldBriefingConfigured),
    readBlockIndexMeans: jest.mocked(readBlockIndexMeans),
    retrieve: jest.mocked(retrieve),
};

const ctx = makeRequestContext('ADMIN');

function fieldLocation(over: Record<string, unknown> = {}) {
    return { id: 'loc1', name: 'North 40', kind: 'FIELD', status: 'ACTIVE', ...over } as never;
}

beforeEach(() => {
    jest.clearAllMocks();
    mockRedis = null;
    // Sensible defaults; individual tests override.
    mocks.listLocations.mockResolvedValue([]);
    mocks.listLocationParcels.mockResolvedValue({ locationId: 'loc1', bounds: null, parcels: [] } as never);
    mocks.listMyFarmTasks.mockResolvedValue([] as never);
    mocks.listLogEntries.mockResolvedValue([] as never);
    mocks.getSeasonRecap.mockResolvedValue(null as never);
    // `FieldIndexMeans` carries the imagery's real acquisition date alongside
    // the means; "no clear pixels" means all three are absent.
    mocks.readBlockIndexMeans.mockResolvedValue({ ndvi: null, ndmi: null, acquiredDate: null, source: null });
    mocks.generateFieldBriefing.mockResolvedValue({ headline: 'H', summary: 'S', actions: [] });
    mocks.retrieve.mockResolvedValue([]);
});

describe('getFieldBriefing', () => {
    it('returns aiConfigured:false and skips the LLM when no Claude key is set', async () => {
        mocks.isFieldBriefingConfigured.mockReturnValue(false);

        const res = await getFieldBriefing(ctx);

        expect(res.aiConfigured).toBe(false);
        expect(res.briefing).toBeNull();
        expect(res.sources).toEqual([]);
        expect(mocks.generateFieldBriefing).not.toHaveBeenCalled();
        expect(mocks.listLocations).not.toHaveBeenCalled();
        expect(mocks.retrieve).not.toHaveBeenCalled();
    });

    it('reads each block\'s satellite means over its parcels and briefs', async () => {
        mocks.isFieldBriefingConfigured.mockReturnValue(true);
        mocks.listLocations.mockResolvedValue([fieldLocation()]);
        mocks.listLocationParcels.mockResolvedValue({
            locationId: 'loc1',
            bounds: [1, 2, 3, 4],
            parcels: [{ cropType: 'wheat', areaHa: 40, geometry: { type: 'Polygon', coordinates: [] } }],
        } as never);
        mocks.readBlockIndexMeans.mockResolvedValue({ ndvi: 0.74, ndmi: 0.31, acquiredDate: '2026-06-12', source: 'sentinel2' });
        mocks.getSeasonRecap.mockResolvedValue({
            seasonName: 'Summer', year: 2026, totalAreaHa: 40, totalYieldTonnes: 0,
            avgYieldTPerHa: null, activityCount: 3, topFields: [], costPerHa: null,
        } as never);
        mocks.listMyFarmTasks.mockResolvedValue([{}, {}, {}] as never);
        mocks.listLogEntries.mockResolvedValue([{}, {}] as never);
        mocks.retrieve.mockResolvedValue([
            { id: 'c1', source: 'Agri-SaaS agronomy desk (original)', sourceType: 'EXTERNAL', text: 'Wheat scouting notes.', language: 'en', score: 0.5 },
        ]);
        mocks.generateFieldBriefing.mockResolvedValue({
            headline: 'Water stress in River Paddock', summary: 'x', actions: [],
        });

        const res = await getFieldBriefing(ctx);

        expect(mocks.readBlockIndexMeans).toHaveBeenCalledTimes(1);
        expect(mocks.readBlockIndexMeans.mock.calls[0]![1]).toBe('loc1');
        expect(res.aiConfigured).toBe(true);
        expect(res.satelliteConfigured).toBe(true);
        expect(res.satelliteAvailable).toBe(true);
        expect(res.briefing).toEqual({ headline: 'Water stress in River Paddock', summary: 'x', actions: [] });

        // W1/#89 — retrieval is keyed off the field's own crop, bounded
        // to a small topK, and the result is both handed to the model AND
        // surfaced on the payload for the card's citation footer (W2/#90).
        // Asked by every name the crop has, and ONLY for passages about it
        // (`rag-crop-filter.test.ts` runs the filter on Postgres).
        expect(mocks.retrieve).toHaveBeenCalledTimes(1);
        expect(mocks.retrieve.mock.calls[0][1]).toEqual({
            query: 'Wheat Пшеница',
            cropNames: ['Wheat', 'Пшеница'],
            topK: 3,
            includeGlobal: true,
        });
        expect(res.sources).toEqual([{ source: 'Agri-SaaS agronomy desk (original)', sourceType: 'EXTERNAL' }]);

        // The context handed to Haiku carries the field + signals.
        const arg = mocks.generateFieldBriefing.mock.calls[0][0];
        expect(arg.satelliteAvailable).toBe(true);
        expect(arg.openTaskCount).toBe(3);
        expect(arg.recentJournalCount).toBe(2);
        expect(arg.fields[0]).toMatchObject({
            name: 'North 40', crops: ['wheat'], areaHa: 40, ndvi: 0.74, ndmi: 0.31,
        });
        expect(arg.knowledgeContext).toEqual([
            { source: 'Agri-SaaS agronomy desk (original)', text: 'Wheat scouting notes.' },
        ]);
    });

    it.each([
        ['Canola', ['Canola', 'Рапица']],
        ['Grass', ['Grass', 'Тревна площ']],
        // An imported parcel carries whatever the file held.
        ['Пшеница', ['Пшеница', 'Wheat']],
        ['Лавандула', ['Лавандула']],
    ])('asks about %s by its names', async (cropType, names) => {
        mocks.isFieldBriefingConfigured.mockReturnValue(true);
        mocks.listLocations.mockResolvedValue([fieldLocation()]);
        mocks.listLocationParcels.mockResolvedValue({
            locationId: 'loc1', bounds: null, parcels: [{ cropType, areaHa: 10 }],
        } as never);
        const res = await getFieldBriefing(ctx);
        expect(mocks.retrieve.mock.calls[0][1]).toMatchObject({ cropNames: names });
        expect(res.sources).toEqual([]);
    });

    it('skips KB retrieval when no field carries a crop yet', async () => {
        mocks.isFieldBriefingConfigured.mockReturnValue(true);
        mocks.listLocations.mockResolvedValue([fieldLocation()]);
        mocks.listLocationParcels.mockResolvedValue({
            locationId: 'loc1',
            bounds: null,
            parcels: [{ cropType: null, areaHa: 10 }],
        } as never);
        mocks.generateFieldBriefing.mockResolvedValue({ headline: 'H3', summary: 'S3', actions: [] });

        const res = await getFieldBriefing(ctx);

        expect(mocks.retrieve).not.toHaveBeenCalled();
        expect(res.sources).toEqual([]);
        expect(mocks.generateFieldBriefing.mock.calls[0][0].knowledgeContext).toEqual([]);
    });

    it('skips the satellite for a block with no outline, and still briefs from farm records', async () => {
        mocks.isFieldBriefingConfigured.mockReturnValue(true);
        mocks.listLocations.mockResolvedValue([fieldLocation()]);
        mocks.listLocationParcels.mockResolvedValue({
            locationId: 'loc1',
            bounds: [1, 2, 3, 4],
            parcels: [{ cropType: 'wheat', areaHa: 40 }],
        } as never);
        mocks.generateFieldBriefing.mockResolvedValue({ headline: 'H2', summary: 'S2', actions: [] });

        const res = await getFieldBriefing(ctx);

        expect(mocks.readBlockIndexMeans).not.toHaveBeenCalled();
        // The public archive needs no credentials (#3594).
        expect(res.satelliteConfigured).toBe(true);
        expect(res.satelliteAvailable).toBe(false);
        expect(res.briefing).not.toBeNull();
        expect(mocks.generateFieldBriefing).toHaveBeenCalledTimes(1);
        expect(mocks.generateFieldBriefing.mock.calls[0][0].satelliteAvailable).toBe(false);
    });
});

describe('getFieldBriefing pays once', () => {
    const redis = new RedisMock();
    beforeEach(async () => {
        await redis.flushall();
        mockRedis = redis;
        mocks.isFieldBriefingConfigured.mockReturnValue(true);
    });

    it('for requests that arrive together, and every one gets the briefing', async () => {
        mocks.generateFieldBriefing.mockImplementation(async () => {
            await new Promise((r) => setTimeout(r, 100));
            return { headline: 'H', summary: 'S', actions: [] };
        });
        const all = await Promise.all(Array.from({ length: 5 }, () => getFieldBriefing(ctx)));
        expect(mocks.generateFieldBriefing).toHaveBeenCalledTimes(1);
        for (const r of all) expect(r.briefing?.headline).toBe('H');
    });

    it('for a failed generation, until its short window ends', async () => {
        mocks.generateFieldBriefing.mockResolvedValue(null);
        expect((await getFieldBriefing(ctx)).briefing).toBeNull();
        expect((await getFieldBriefing(ctx)).briefing).toBeNull();
        expect(mocks.generateFieldBriefing).toHaveBeenCalledTimes(1);

        const [key] = await redis.keys('field-briefing:*');
        const ttl = await redis.ttl(key);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(15 * 60);

        await redis.del(key);
        mocks.generateFieldBriefing.mockResolvedValue({ headline: 'H', summary: 'S', actions: [] });
        expect((await getFieldBriefing(ctx)).briefing?.headline).toBe('H');
    });

    it('and without Redis generates each time, as before', async () => {
        mockRedis = null;
        await getFieldBriefing(ctx);
        await getFieldBriefing(ctx);
        expect(mocks.generateFieldBriefing).toHaveBeenCalledTimes(2);
    });
});

describe('getFieldBriefing: the reader’s language (owner, 2026-12-26)', () => {
    const asReader = (uiLanguage: string | undefined) =>
        runWithRequestContext({ requestId: 'r1', startTime: 0, uiLanguage }, () => getFieldBriefing(ctx));
    const asked = () => mocks.generateFieldBriefing.mock.calls.map(([input]) => input.locale);

    beforeEach(() => mocks.isFieldBriefingConfigured.mockReturnValue(true));

    it('is the person’s own setting, which a phone sends no cookie for', async () => {
        await asReader('bg');
        expect(asked()).toEqual(['bg']);
    });

    it('is Bulgarian when the setting is not known', async () => {
        await asReader(undefined);
        expect(asked()).toEqual(['bg']);
    });

    it('keeps one copy a language, so the first reader does not choose for the farm', async () => {
        mockRedis = new RedisMock();
        mocks.generateFieldBriefing.mockImplementation(async (input) => ({ headline: input.locale!, summary: 'S', actions: [] }));

        expect((await asReader('en')).briefing?.headline).toBe('en');
        expect((await asReader('bg')).briefing?.headline).toBe('bg');
        expect((await asReader('en')).briefing?.headline).toBe('en');
        expect(asked()).toEqual(['en', 'bg']);
    });

    it('says where each crop is in its year, once a crop', async () => {
        mocks.listLocations.mockResolvedValue([fieldLocation(), fieldLocation({ id: 'loc2' })]);
        mocks.listLocationParcels.mockResolvedValue({
            locationId: 'loc1',
            bounds: null,
            parcels: [{ cropType: 'Пшеница' }, { cropType: 'Wheat' }, { cropType: 'Grass' }],
        } as never);

        await asReader('bg');

        const lines = mocks.generateFieldBriefing.mock.calls[0]![0].cropSeasons!;
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^wheat: sown 09-25 to 11-10, harvested 06-15 to 07-31\. Now: /);
    });
});
