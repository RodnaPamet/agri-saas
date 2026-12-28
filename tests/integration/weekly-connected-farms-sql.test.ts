/**
 * The Weekly Connected Farms report counts what the plan defined (#3865).
 *
 * `docs/runbooks/weekly-connected-farms.sql` is read by a person, so nothing
 * else in the repo would notice a renamed column or a join that counts the
 * wrong side. This runs the file itself, with the psql variable substituted,
 * over made-up conversations in two weeks of 2019, where no other suite writes,
 * and checks the numbers.
 *
 * Every rule is held by a row that must NOT count, beside one that must.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SQL_PATH = resolve(__dirname, '../../docs/runbooks/weekly-connected-farms.sql');
const TAG = `wcf-${randomUUID().slice(0, 8)}`;
/** A farm and a person in it, by letter. These tables hold plain ids, no FK. */
const farm = (l: string) => `${TAG}-farm-${l}`;
const person = (l: string) => `${TAG}-person-${l}`;

/** A Wednesday; the report is asked to start here and must start on Monday. */
const SINCE = '2019-03-06';
const WEEK_1 = '2019-03-04';
const WEEK_2 = '2019-03-11';
const WEEK_3 = '2019-03-18';

type Row = { section: string; item: string; value: string | null };

function statements(): string[] {
    return readFileSync(SQL_PATH, 'utf8')
        .split('\n')
        .filter((l) => !l.trimStart().startsWith('--') && !l.trimStart().startsWith('\\'))
        .join('\n')
        .replace(/:'since'/g, `'${SINCE}'`)
        .split(/;\s*\n/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !/^(BEGIN READ ONLY|ROLLBACK)$/i.test(s));
}

async function report(): Promise<Map<string, string | null>> {
    const all = new Map<string, string | null>();
    await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        for (const s of statements()) {
            for (const r of (await tx.$queryRawUnsafe(s)) as Row[]) {
                expect(Object.keys(r).sort()).toEqual(['item', 'section', 'value']);
                all.set(r.item, r.value);
            }
        }
    });
    return all;
}

let channelId = '';

async function post(
    author: string,
    farmLetter: string | null,
    at: string,
    extra: { parentPostId?: string; kind?: 'CARD'; removedByModerationAt?: Date; autoHiddenAt?: Date; deletedAt?: Date } = {},
) {
    const row = await prisma.channelPost.create({
        data: {
            channelId,
            authorUserId: person(author),
            authorTenantId: farmLetter ? farm(farmLetter) : null,
            body: 'x',
            createdAt: new Date(at),
            ...extra,
        },
    });
    return row.id;
}

async function conversation(
    a: string,
    b: string,
    messages: Array<[sender: string, at: string]>,
    farms: Record<string, string | null> = {},
) {
    await prisma.conversation.create({
        data: {
            initiatedByUserId: person(a),
            participants: {
                create: [a, b].map((l) => ({
                    userId: person(l),
                    farmTenantId: l in farms ? farms[l] : farm(l),
                })),
            },
            messages: {
                create: messages.map(([s, at]) => ({
                    senderUserId: person(s),
                    body: 'x',
                    createdAt: new Date(at),
                })),
            },
        },
    });
}

async function thread(
    seller: string,
    buyer: string,
    messages: Array<[sender: string, at: string, removedByModerationAt?: Date]>,
) {
    const listing = await prisma.exchangeListing.create({
        data: {
            sellerTenantId: farm(seller),
            sellerUserId: person(seller),
            side: 'SELL',
            commodity: 'wheat',
            quantityTonnes: 1,
            regionCode: TAG,
            regionName: TAG,
            lat: 42,
            lon: 25,
        },
    });
    await prisma.exchangeThread.create({
        data: {
            listingId: listing.id,
            inquirerTenantId: farm(buyer),
            inquirerUserId: person(buyer),
            messages: {
                create: messages.map(([s, at, removedByModerationAt]) => ({
                    senderTenantId: farm(s),
                    senderUserId: person(s),
                    body: 'x',
                    removedByModerationAt,
                    createdAt: new Date(at),
                })),
            },
        },
    });
}

describeFn('weekly-connected-farms.sql counts farms that were answered by another farm', () => {
    let items = new Map<string, string | null>();

    beforeAll(async () => {
        const channel = await prisma.channel.create({
            data: { key: `topic:${TAG}`, nameBg: TAG, nameEn: TAG, kind: 'TOPIC' },
        });
        channelId = channel.id;

        // ── week 1, channels ──
        const asked = await post('a', 'a', '2019-03-05T08:00:00Z');
        // Counts: farm A was answered by farm B. Twice, and still one farm.
        await post('b', 'b', '2019-03-05T09:00:00Z', { parentPostId: asked });
        await post('b', 'b', '2019-03-05T10:00:00Z', { parentPostId: asked });
        // Not: a colleague in the same farm.
        const inHouse = await post('c', 'c', '2019-03-05T08:00:00Z');
        await post('c2', 'c', '2019-03-05T09:00:00Z', { parentPostId: inHouse });
        // Not: the same person answering from another of their farms.
        const self = await post('d', 'd', '2019-03-05T08:00:00Z');
        await post('d', 'b', '2019-03-05T09:00:00Z', { parentPostId: self });
        // Not: an answer to an automatic card.
        const card = await post('e', 'e', '2019-03-05T08:00:00Z', { kind: 'CARD' });
        await post('b', 'b', '2019-03-05T09:00:00Z', { parentPostId: card });
        // Not: an answer moderation took down.
        const spammed = await post('f', 'f', '2019-03-05T08:00:00Z');
        await post('b', 'b', '2019-03-05T09:00:00Z', {
            parentPostId: spammed,
            removedByModerationAt: new Date(),
        });
        // Not: an answer hidden after several reports.
        const hidden = await post('q', 'q', '2019-03-05T08:00:00Z');
        await post('b', 'b', '2019-03-05T09:00:00Z', { parentPostId: hidden, autoHiddenAt: new Date() });
        // Counts: farm R was answered, although the answer was later deleted.
        const answered = await post('r', 'r', '2019-03-05T08:00:00Z');
        await post('b', 'b', '2019-03-05T09:00:00Z', { parentPostId: answered, deletedAt: new Date() });
        // Not in the result, but reported: the author's farm is not recorded.
        const noFarm = await post('g', null, '2019-03-05T08:00:00Z');
        await post('b', 'b', '2019-03-05T09:00:00Z', { parentPostId: noFarm });

        // ── week 1, direct messages ──
        // H opens, I answers: H is connected. I got only the opening message.
        await conversation('h', 'i', [
            ['h', '2019-03-06T08:00:00Z'],
            ['i', '2019-03-06T09:00:00Z'],
        ]);
        // Not: never answered.
        await conversation('j', 'k', [
            ['j', '2019-03-06T08:00:00Z'],
            ['j', '2019-03-06T09:00:00Z'],
        ]);

        // ── week 1, «Борса»: L asks and M answers, A asks and B answers ──
        // A is already counted from the channel: two places, one farm.
        await thread('m', 'l', [
            ['l', '2019-03-07T08:00:00Z'],
            ['m', '2019-03-07T09:00:00Z'],
        ]);
        await thread('b', 'a', [
            ['a', '2019-03-07T08:00:00Z'],
            ['b', '2019-03-07T09:00:00Z'],
        ]);

        // Not: the answer S got was taken down.
        await thread('b', 's', [
            ['s', '2019-03-07T08:00:00Z'],
            ['b', '2019-03-07T09:00:00Z', new Date()],
        ]);

        // ── the week boundary ──
        // Sunday 23:30 in Sofia is still week 1; 00:30 on Monday is week 2,
        // although both are the same Sunday in UTC.
        const late = await post('n', 'n', '2019-03-10T20:00:00Z');
        await post('b', 'b', '2019-03-10T21:30:00Z', { parentPostId: late });
        const early = await post('o', 'o', '2019-03-10T20:00:00Z');
        await post('b', 'b', '2019-03-10T22:30:00Z', { parentPostId: early });

        // ── before `since` ──
        const old = await post('p', 'p', '2019-02-25T08:00:00Z');
        await post('b', 'b', '2019-02-26T08:00:00Z', { parentPostId: old });

        items = await report();
    }, 60_000);

    afterAll(async () => {
        await prisma.exchangeListing.deleteMany({ where: { regionCode: TAG } });
        await prisma.conversation.deleteMany({ where: { initiatedByUserId: { startsWith: TAG } } });
        if (channelId) await prisma.channel.delete({ where: { id: channelId } });
        await prisma.$disconnect();
    });

    it('is read-only and leaves no psql variable behind', () => {
        const raw = readFileSync(SQL_PATH, 'utf8');
        expect(raw).toMatch(/^BEGIN READ ONLY;$/m);
        expect(raw).toMatch(/^ROLLBACK;$/m);
        expect(statements().length).toBe(3);
        for (const s of statements()) expect(s).not.toMatch(/:'[a-z_]+'/);
    });

    it('sees past RLS, and prints the size of each table', () => {
        expect(items.get('rls_bypassed')).toBe('true');
        for (const t of ['channel_reply', 'direct_message', 'exchange_message']) {
            expect(Number(items.get(`${t}_rows_all_time`))).toBeGreaterThan(0);
        }
    });

    it('counts each place by the farm that was answered', () => {
        // A, N and R. Not C, D, E, F, G, Q.
        expect(items.get(`channel_${WEEK_1}`)).toBe('3');
        // H. Not I (only got an opening message), J or K.
        expect(items.get(`direct_message_${WEEK_1}`)).toBe('1');
        // L and A. Not S.
        expect(items.get(`exchange_${WEEK_1}`)).toBe('2');
    });

    it('counts a farm once across places', () => {
        // A, N, R, H, L: five, where the three places add up to six.
        expect(items.get(`connected_farms_${WEEK_1}`)).toBe('5');
    });

    it('cuts weeks at midnight on Monday in Bulgaria', () => {
        expect(items.get(`connected_farms_${WEEK_2}`)).toBe('1');
        expect(items.get(`channel_${WEEK_2}`)).toBe('1');
    });

    it('prints a week with no answers as zero, and none before the start', () => {
        expect(items.get(`connected_farms_${WEEK_3}`)).toBe('0');
        expect(items.has('connected_farms_2019-02-25')).toBe(false);
    });

    it('marks the week that is still running', () => {
        const open = [...items.keys()].filter((k) => k.startsWith('connected_farms_') && k.endsWith('_incomplete'));
        expect(open).toHaveLength(1);
    });

    it('reports the replies it could not attribute', () => {
        // Other suites leave farmless posts dated today, so at least G's.
        expect(Number(items.get('replies_without_a_farm'))).toBeGreaterThanOrEqual(1);
    });
});
