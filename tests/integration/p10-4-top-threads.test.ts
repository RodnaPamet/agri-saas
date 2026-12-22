/**
 * P10.4 — the home block's top threads, executed against a real database.
 *
 * `readTopThreads` runs under `runInUserContext`, where the membership policy
 * admits the caller's OWN row only. That is the row the query asks about, so
 * the policy and the question agree — and this file is what shows they do,
 * from the context the production caller runs in (#1664's lesson: proving the
 * table's policies is not proving the feature).
 *
 * Every exclusion is paired with a positive in the same channel, so a query
 * that returned nothing at all fails here instead of passing every negative.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { readTopThreads } from '@/app-layer/usecases/channels';
import type { UserContext } from '@/app-layer/types';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const READER = `u-p104-reader-${randomUUID()}`;
const AUTHOR = `u-p104-author-${randomUUID()}`;
const NOW = new Date('2026-12-21T10:00:00Z');
const DAY = 86_400_000;

const ids: string[] = [];
let joined = '';
let notJoined = '';
let archived = '';
let bannedIn = '';

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

async function channel(label: string, extra: { archivedAt?: Date } = {}): Promise<string> {
    const c = await prisma.channel.create({
        data: { key: `crop:p104-${label}-${randomUUID()}`, nameBg: label, nameEn: label, kind: 'CROP', ...extra },
        select: { id: true },
    });
    ids.push(c.id);
    return c.id;
}

async function thread(
    channelId: string,
    body: string,
    replies: Date[],
    extra: Record<string, unknown> = {},
): Promise<string> {
    const p = await prisma.channelPost.create({
        data: { channelId, authorUserId: AUTHOR, body, createdAt: new Date(NOW.getTime() - 20 * DAY), ...extra },
        select: { id: true },
    });
    for (const at of replies) {
        await prisma.channelPost.create({
            data: { channelId, authorUserId: AUTHOR, body: 'reply', parentPostId: p.id, createdAt: at },
        });
    }
    return p.id;
}

describeFn('P10.4 — readTopThreads', () => {
    let busy = '';
    let quiet = '';
    let stale = '';
    let hidden = '';
    let elsewhere = '';
    let inArchived = '';
    let inBanned = '';

    beforeAll(async () => {
        await prisma.$connect();
        joined = await channel('joined');
        notJoined = await channel('not-joined');
        archived = await channel('archived', { archivedAt: NOW });
        bannedIn = await channel('banned');

        await prisma.channelMembership.createMany({
            data: [
                { channelId: joined, userId: READER },
                { channelId: archived, userId: READER },
                { channelId: bannedIn, userId: READER, bannedAt: NOW },
            ],
        });

        const recent = (n: number) => Array.from({ length: n }, (_, i) => new Date(NOW.getTime() - (i + 1) * 3_600_000));
        busy = await thread(joined, 'busy', recent(3));
        quiet = await thread(joined, 'quiet', recent(1));
        // Active only BEFORE the window — ten days ago.
        stale = await thread(joined, 'stale', [new Date(NOW.getTime() - 10 * DAY)]);
        hidden = await thread(joined, 'hidden', recent(5), { removedByModerationAt: NOW });
        elsewhere = await thread(notJoined, 'elsewhere', recent(5));
        inArchived = await thread(archived, 'archived', recent(5));
        inBanned = await thread(bannedIn, 'banned', recent(5));
    }, 60_000);

    afterAll(async () => {
        await prisma.channel.deleteMany({ where: { id: { in: ids } } });
        await prisma.$disconnect();
    });

    it('returns the joined channel’s active threads, busiest first', async () => {
        const rows = await readTopThreads(ctxFor(READER), { now: NOW });
        expect(rows.map((r) => r.post.id)).toEqual([busy, quiet]);
        expect(rows[0].channelId).toBe(joined);
        expect(rows[0].post.replyCount).toBe(3);
    }, 60_000);

    it('leaves out threads that are stale, hidden, or in a channel not joined, archived or banned from', async () => {
        const got = new Set((await readTopThreads(ctxFor(READER), { now: NOW })).map((r) => r.post.id));
        for (const id of [stale, hidden, elsewhere, inArchived, inBanned]) {
            expect({ id, present: got.has(id) }).toEqual({ id, present: false });
        }
    }, 60_000);

    it('a person who joined nothing gets an empty list — never a suggestion', async () => {
        const rows = await readTopThreads(ctxFor(`u-p104-nobody-${randomUUID()}`), { now: NOW });
        expect(rows).toEqual([]);
    }, 60_000);
});
