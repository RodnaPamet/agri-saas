/**
 * The «Начало» top ten against the real database (#3473): the pull ranks
 * what is new and unscored in the last 48 hours, once; `sort=important`
 * returns the highest scores first, topped up with the newest unscored ones.
 * The model is stubbed — what is under test is which rows it sees and how
 * its scores come back out.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

const scoreNewsImportance = jest.fn();
jest.mock('@/app-layer/ai/news-importance', () => ({
    ...(jest.requireActual('@/app-layer/ai/news-importance') as object),
    scoreNewsImportance: (...a: unknown[]) => scoreNewsImportance(...a),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { rankRecentNews } from '@/app-layer/jobs/market-news-pull';
import { getMarketNews } from '@/app-layer/usecases/trends';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const SOURCE = `eval-${TAG}`;
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

describe('news importance — execution status', () => {
    it('reports whether the DB-backed assertions ran', () => {
        if (!DB_AVAILABLE) console.warn('[news-importance] SKIPPED — no database reachable.');
        expect(true).toBe(true);
    });
});

describeFn('news importance — real database', () => {
    const ids: Record<string, string> = {};

    beforeAll(async () => {
        await db.marketNewsItem.deleteMany({});
        const make = async (key: string, publishedAt: Date, importance: number | null) => {
            const row = await db.marketNewsItem.create({
                data: {
                    source: SOURCE, category: 'general', title: `${key} ${TAG}`, url: `https://example.test/${key}-${TAG}`,
                    publishedAt, guidHash: `${key}-${TAG}`, importance,
                },
                select: { id: true },
            });
            ids[key] = row.id;
        };
        await make('scoredHigh', hoursAgo(10), 90);
        await make('scoredLow', hoursAgo(2), 20);
        await make('newUnscored', hoursAgo(1), null);
        await make('olderUnscored', hoursAgo(20), null);
        await make('outsideWindow', hoursAgo(80), null);
        await make('outsideScored', hoursAgo(80), 99);
    });

    afterAll(async () => {
        await db.marketNewsItem.deleteMany({ where: { source: SOURCE } });
        await db.$disconnect();
    });

    it('ranks only the unscored articles of the last 48 hours, and writes the scores back', async () => {
        scoreNewsImportance.mockImplementation(async (items: { id: string }[]) =>
            new Map(items.map((i) => [i.id, i.id === ids.newUnscored ? 70 : 40])));
        const ranked = await rankRecentNews(db, new Date());
        const seen = (scoreNewsImportance.mock.calls[0]?.[0] as { id: string }[]).map((i) => i.id).sort();
        expect(seen).toEqual([ids.newUnscored, ids.olderUnscored].sort());
        expect(ranked).toBe(2);
        const row = await db.marketNewsItem.findUnique({ where: { id: ids.newUnscored }, select: { importance: true, importanceAt: true } });
        expect(row?.importance).toBe(70);
        expect(row?.importanceAt).not.toBeNull();
    });

    it('a second pull pays for nothing already scored', async () => {
        scoreNewsImportance.mockClear();
        expect(await rankRecentNews(db, new Date())).toBe(0);
        expect(scoreNewsImportance).not.toHaveBeenCalled();
    });

    it('sort=important: highest first, window only, topped up with the newest unscored', async () => {
        await db.marketNewsItem.update({ where: { id: ids.olderUnscored }, data: { importance: null } });
        const top = await getMarketNews('all', 10, { sort: 'important' });
        const order = top.items.map((i) => i.id);
        expect(order).toEqual([ids.scoredHigh, ids.newUnscored, ids.scoredLow, ids.olderUnscored]);
        expect(order).not.toContain(ids.outsideScored);
        expect(top.nextCursor).toBeNull();
    });

    it('control: the default feed is still newest first, window or not', async () => {
        const feed = await getMarketNews('all', 10);
        const order = feed.items.map((i) => i.id);
        expect(order.slice(0, 2)).toEqual([ids.newUnscored, ids.scoredLow]);
        expect(order).toContain(ids.outsideScored);
    });
});
