/**
 * A look at a parcel's owners never downloads a register itself, and however
 * many settlements are asked about, at most three registers are on their way.
 * Real Lua (ioredis-mock) for the claim; the queue and КАИС are doubles.
 */
import RedisMock from 'ioredis-mock';

const redis = new RedisMock();
jest.mock('@/lib/redis', () => ({ getRedis: () => redis }));
const ENV: Record<string, unknown> = { CADASTRE_OPENDATA_INDEX_URL: 'https://kais.test' };
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return { ...actual, env: new Proxy(actual.env, { get: (t, k) => (k in ENV ? ENV[k as string] : t[k]) }) };
});
const fresh = new Set<string>();
const byEkatte = ({ where }: { where: { ekatte?: string } }) =>
    Promise.resolve(where.ekatte && fresh.has(where.ekatte) ? { id: 'x', cadastralId: 'x' } : null);
jest.mock('@/lib/prisma', () => ({
    prisma: {
        cadastreOwner: { findFirst: byEkatte, findMany: async () => [], deleteMany: jest.fn(), createMany: jest.fn() },
        cadastreParcelPrivateOwners: {
            findFirst: byEkatte, findUnique: async () => null, deleteMany: jest.fn(), createMany: jest.fn(),
        },
        $transaction: jest.fn(async () => []),
    },
}));
jest.mock('@/lib/db-context', () => ({ runInTenantContext: jest.fn(async () => null) }));
const enqueueMock = jest.fn(async (..._args: unknown[]) => ({ id: 'j' }));
jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: (...a: unknown[]) => enqueueMock(...a) }));
const download = jest.fn();
jest.mock('@/lib/cadastre/opendata-client', () => ({
    ...jest.requireActual('@/lib/cadastre/opendata-client'),
    CadastreOpenDataClient: class { fetchOwnershipArchive = download; },
}));
const extract = jest.fn();
jest.mock('@/lib/cadastre/ownership', () => ({ extractOwnershipFromZip: (...a: unknown[]) => extract(...a) }));

import { cadastreParcelOwners } from '@/app-layer/usecases/cadastre-owners';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('READER');
/** Six settlements, one parcel each. */
const IDS = ['90001', '90002', '90003', '90004', '90005', '90006'].map((e) => `${e}.13.2`);

async function look(ids: string[]) {
    const all = Promise.all(ids.map((id) => cadastreParcelOwners(ctx, id)));
    for (let i = 0; i < 12; i++) await jest.advanceTimersByTimeAsync(1_000);
    return (await all).map((o) => o.state);
}

beforeEach(async () => {
    await redis.flushall();
    fresh.clear();
    jest.clearAllMocks();
    download.mockImplementation(() => new Promise(() => {}));
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
});
afterEach(() => jest.useRealTimers());

describe('cadastre owners — the register fetch is bounded', () => {
    it('six settlements at once start three fetches, none of them here', async () => {
        expect(await look(IDS)).toEqual(Array(6).fill('pending'));
        expect(download).not.toHaveBeenCalled();
        expect(enqueueMock).toHaveBeenCalledTimes(3);
        // Asking again while they run starts nothing more.
        await look(IDS);
        expect(enqueueMock).toHaveBeenCalledTimes(3);
    });

    it('answers as soon as the register arrives', async () => {
        enqueueMock.mockImplementationOnce(async () => { fresh.add('90001'); return { id: 'j' }; });
        expect(await look([IDS[0]])).toEqual(['ready']);
    });

    it('a failed register is not tried again inside its window, and frees its slot', async () => {
        const { runCadastreOwnersFetch } = await import('@/app-layer/jobs/cadastre-owners-fetch');
        await look(IDS);
        download.mockRejectedValue(new Error('portal down'));
        await expect(runCadastreOwnersFetch({ ekatte: '90001' })).rejects.toThrow('portal down');
        enqueueMock.mockClear();
        expect(await look([IDS[0]])).toEqual(['unavailable']);
        expect(enqueueMock).not.toHaveBeenCalled();
        // Its slot went to the settlement that was waiting.
        expect(await look([IDS[3]])).toEqual(['pending']);
        expect(enqueueMock).toHaveBeenCalledWith('cadastre-owners-fetch', { ekatte: '90004' }, expect.anything());
    });

    it('a register that names nobody is not fetched on every look', async () => {
        const { runCadastreOwnersFetch } = await import('@/app-layer/jobs/cadastre-owners-fetch');
        download.mockResolvedValue({ buffer: Buffer.alloc(0), sourceDate: '2026-11-01' });
        extract.mockResolvedValue({ companies: [], privateCounts: new Map() });
        await runCadastreOwnersFetch({ ekatte: '90001' });
        expect(await look([IDS[0]])).toEqual(['unavailable']);
        expect(enqueueMock).not.toHaveBeenCalled();
    });
});
