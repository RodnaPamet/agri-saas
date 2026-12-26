/**
 * «Обобщи» on an МЗХ document (owner, 2026-12-08, #3457): the points the
 * model may return, and the usecase's outcomes. The kept-once behaviour on a
 * real database is in `tests/integration/mzh-documents-feed.test.ts`.
 */
const findUnique = jest.fn();
const updateMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
    prisma: { sourceDocumentDiscovery: { findUnique: (...a: unknown[]) => findUnique(...a), updateMany: (...a: unknown[]) => updateMany(...a) } },
}));

let mockRedis: unknown = null;
jest.mock('@/lib/redis', () => ({ getRedis: () => mockRedis }));

import RedisMock from 'ioredis-mock';

import { parseKeyPoints, MAX_POINTS } from '@/app-layer/ai/mzh-key-points';
import { keyPointsForMzhDocument } from '@/app-layer/usecases/mzh-key-points';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('READER');
const row = (over: Record<string, unknown> = {}) => ({
    id: 'doc-1',
    url: 'https://www.mzh.government.bg/media/filer_public/2026/11/17/naredba.pdf',
    series: 'naredba',
    title: 'Наредба',
    keyPoints: [],
    keyPointsAt: null,
    ...over,
});
const three = ['Наредба за млади фермери.', 'Срок до 31 март.', 'До 25 000 евро.'];

beforeEach(() => {
    mockRedis = null;
    findUnique.mockReset();
    updateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe('parseKeyPoints', () => {
    it('keeps three to six clean points, numbering and bullets taken off', () => {
        expect(parseKeyPoints({ points: ['1. Първо.', '• Второ.', '- Трето.'] })).toEqual(['Първо.', 'Второ.', 'Трето.']);
        const many = Array.from({ length: 9 }, (_, i) => `Точка ${i + 1}.`);
        expect(parseKeyPoints({ points: many })).toHaveLength(MAX_POINTS);
    });

    it('drops a point that names the app, and refuses fewer than three', () => {
        expect(parseKeyPoints({ points: ['Едно.', 'Agrent може да го покаже.', 'Две.'] })).toBeNull();
        expect(parseKeyPoints({ points: ['Едно.', 'В Агрент е полезно.', 'Две.', 'Три.'] })).toEqual(['Едно.', 'Две.', 'Три.']);
    });

    it('refuses anything that is not a list of strings', () => {
        expect(parseKeyPoints(null)).toBeNull();
        expect(parseKeyPoints({ points: 'Едно. Две. Три.' })).toBeNull();
        expect(parseKeyPoints({ points: [1, 2, 3] })).toBeNull();
    });
});

describe('keyPointsForMzhDocument', () => {
    const deps = (over: Record<string, unknown> = {}) => ({
        readText: jest.fn(async () => 'текст на наредбата'),
        write: jest.fn(async () => three),
        configured: () => true,
        now: () => new Date('2026-12-08T09:00:00Z'),
        ...over,
    });

    it('is null for a document the feed never listed', async () => {
        findUnique.mockResolvedValue(null);
        expect(await keyPointsForMzhDocument(ctx, 'nope', deps())).toBeNull();
    });

    it('answers kept points without reading or asking anything', async () => {
        findUnique.mockResolvedValue(row({ keyPoints: three, keyPointsAt: new Date() }));
        const d = deps();
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', d)).toEqual({ state: 'ok', points: three });
        expect(d.readText).not.toHaveBeenCalled();
        expect(d.write).not.toHaveBeenCalled();
    });

    it('writes the points on the first tap, only where none were kept', async () => {
        findUnique.mockResolvedValue(row());
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', deps())).toEqual({ state: 'ok', points: three });
        expect(updateMany).toHaveBeenCalledWith({
            where: { id: 'doc-1', keyPointsAt: null },
            data: { keyPoints: three, keyPointsAt: new Date('2026-12-08T09:00:00Z') },
        });
    });

    it('serves the points another tap stored first', async () => {
        const theirs = ['Тяхна първа.', 'Тяхна втора.', 'Тяхна трета.'];
        findUnique
            .mockResolvedValueOnce(row())
            .mockResolvedValueOnce({ keyPoints: [] })
            .mockResolvedValueOnce({ keyPoints: theirs });
        updateMany.mockResolvedValue({ count: 0 });
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', deps())).toEqual({ state: 'ok', points: theirs });
    });

    it('is unreadable when there is no text, and asks no model', async () => {
        findUnique.mockResolvedValue(row());
        const d = deps({ readText: jest.fn(async () => null) });
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', d)).toEqual({ state: 'unreadable' });
        expect(d.write).not.toHaveBeenCalled();
    });

    it('is unreadable for a link that is not МЗХ’s, and fetches nothing', async () => {
        findUnique.mockResolvedValue(row({ url: 'https://example.test/naredba.pdf' }));
        const d = deps();
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', d)).toEqual({ state: 'unreadable' });
        expect(d.readText).not.toHaveBeenCalled();
    });

    it('is unavailable when no model is configured or none answers usable points, and keeps nothing', async () => {
        findUnique.mockResolvedValue(row());
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', deps({ configured: () => false }))).toEqual({ state: 'unavailable' });
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', deps({ write: jest.fn(async () => null) }))).toEqual({ state: 'unavailable' });
        expect(updateMany).not.toHaveBeenCalled();
    });

    it('stores the points as plain text', async () => {
        findUnique.mockResolvedValue(row());
        const out = await keyPointsForMzhDocument(ctx, 'doc-1', deps({
            write: jest.fn(async () => ['<b>Наредба</b> за млади фермери.', 'Срок до 31 март.', 'До 25 000 евро.']),
        }));
        expect(out).toEqual({ state: 'ok', points: ['Наредба за млади фермери.', 'Срок до 31 март.', 'До 25 000 евро.'] });
    });
});

describe('one paid call per document', () => {
    const redis = new RedisMock();
    let stored: string[] = [];
    beforeEach(async () => {
        await redis.flushall();
        mockRedis = redis;
        stored = [];
        findUnique.mockImplementation(async () =>
            row({ keyPoints: stored, keyPointsAt: stored.length ? new Date() : null }),
        );
        updateMany.mockImplementation(async (a: { data: { keyPoints: string[] } }) => {
            stored = a.data.keyPoints;
            return { count: 1 };
        });
    });
    const deps = (write: jest.Mock) => ({ readText: async () => 'текст', write, configured: () => true });

    it('when several people tap at once, and all of them get the points', async () => {
        const write = jest.fn(async () => {
            await new Promise((r) => setTimeout(r, 100));
            return three;
        });
        const all = await Promise.all(
            Array.from({ length: 5 }, () => keyPointsForMzhDocument(ctx, 'doc-1', deps(write))),
        );
        expect(write).toHaveBeenCalledTimes(1);
        for (const r of all) expect(r).toEqual({ state: 'ok', points: three });
    });

    it('when the answer is unusable, until the hour is up', async () => {
        const write = jest.fn(async (): Promise<string[] | null> => null);
        await keyPointsForMzhDocument(ctx, 'doc-1', deps(write));
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', deps(write))).toEqual({ state: 'unavailable' });
        expect(write).toHaveBeenCalledTimes(1);

        const [key] = await redis.keys('failed:*');
        expect(await redis.ttl(key)).toBeLessThanOrEqual(60 * 60);
        await redis.del(key);
        write.mockResolvedValue(three);
        expect(await keyPointsForMzhDocument(ctx, 'doc-1', deps(write))).toEqual({ state: 'ok', points: three });
    });

    it('and without Redis a failure is retried, as before', async () => {
        mockRedis = null;
        const write = jest.fn(async () => null);
        await keyPointsForMzhDocument(ctx, 'doc-1', deps(write));
        await keyPointsForMzhDocument(ctx, 'doc-1', deps(write));
        expect(write).toHaveBeenCalledTimes(2);
    });
});
