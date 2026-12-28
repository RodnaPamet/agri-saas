/**
 * P10.4 — `getHomeBlocks`: each block gated on its own, failing on its own,
 * and the honest states (`off` / `unavailable`) kept apart.
 *
 * Every dependency is mocked: this is the COMPOSITION (which reads run for
 * whom, and what a failure turns into). `tests/integration/p10-4-top-threads`
 * executes the channel read against a real database.
 */
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: jest.fn() }));
jest.mock('@/app-layer/usecases/inbox', () => ({ listInbox: jest.fn(), INBOX_PAGE_SIZE: 20 }));
jest.mock('@/app-layer/usecases/modules', () => ({ getEnabledModules: jest.fn() }));
jest.mock('@/app-layer/usecases/channels', () => ({ readTopThreads: jest.fn() }));

import { getHomeBlocks } from '@/app-layer/usecases/home-blocks';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { listInbox } from '@/app-layer/usecases/inbox';
import { getEnabledModules } from '@/app-layer/usecases/modules';
import { readTopThreads } from '@/app-layer/usecases/channels';
import { makeRequestContext } from '../helpers/make-context';
import type { UserContext } from '@/app-layer/types';

const flags = isFeatureEnabled as jest.Mock;
const inbox = listInbox as jest.Mock;
const modules = getEnabledModules as jest.Mock;
const threads = readTopThreads as jest.Mock;

// 10:00 in Sofia on 2026-12-21 (UTC+2 in winter).
const NOW = new Date('2026-12-21T08:00:00Z');

const ctx = makeRequestContext('OWNER');
const person = (): UserContext => ({ requestId: 'r', userId: ctx.userId, email: 'p@example.test' });

beforeEach(() => {
    for (const m of [flags, inbox, modules, threads]) m.mockReset();
    flags.mockResolvedValue(true);
    inbox.mockResolvedValue({ items: [], hasMore: false, nextCursor: null });
    modules.mockResolvedValue([]);
    threads.mockResolvedValue([]);
});

describe('awaitingAnswer', () => {
    it('keeps only DM requests awaiting the caller, from the DM half only', async () => {
        inbox.mockResolvedValue({
            items: [
                {
                    source: 'dm', id: 'c1', lastMessageAt: new Date('2026-12-20T10:00:00Z'), awaitingMyAnswer: true, title: 'Здравейте', newestDeleted: false,
                    counterparty: { userId: 'u-other', displayName: 'Иван Петров', farmName: 'ЗК Победа' },
                },
                { source: 'dm', id: 'c2', lastMessageAt: new Date('2026-12-20T09:00:00Z'), awaitingMyAnswer: false, title: 'x' },
            ],
            hasMore: true,
            nextCursor: 'n',
        });
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(inbox).toHaveBeenCalledWith(expect.objectContaining({ userId: ctx.userId }), {
            sources: ['dm'],
            limit: 20,
            // A request from somebody the caller blocked can never be
            // answered; the inbox query leaves it out (p8-5-one-inbox).
            hideBlockedByMe: true,
        });
        expect(out.awaitingAnswer).toEqual({
            state: 'ok',
            items: [
                {
                    conversationId: 'c1',
                    lastMessageAt: '2026-12-20T10:00:00.000Z',
                    preview: 'Здравейте', newestDeleted: false,
                    // Who, by #3772's rules — and never their id.
                    from: { displayName: 'Иван Петров', farmName: 'ЗК Победа' },
                },
            ],
            truncated: true,
        });
        // Read with the page: one inbox call, no lookup per row.
        expect(inbox).toHaveBeenCalledTimes(1);
    });

    it('names nobody when the inbox resolved no public identity', async () => {
        inbox.mockResolvedValue({
            items: [
                { source: 'dm', id: 'c1', lastMessageAt: new Date('2026-12-20T10:00:00Z'), awaitingMyAnswer: true, title: null, counterparty: null },
            ],
            hasMore: false,
            nextCursor: null,
        });
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(out.awaitingAnswer.items[0].from).toEqual({ displayName: null, farmName: null });
        expect(JSON.stringify(out)).not.toContain('userId');
    });

    it('is OFF with the flag off, and never reads the inbox', async () => {
        flags.mockImplementation(async (key: string) => key !== 'social.direct-messages');
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(out.awaitingAnswer.state).toBe('off');
        expect(inbox).not.toHaveBeenCalled();
    });

    it('is OFF with no person (an API key), and so is topThreads', async () => {
        const out = await getHomeBlocks(ctx, null, NOW);
        expect(out.awaitingAnswer.state).toBe('off');
        expect(out.topThreads.state).toBe('off');
        expect(inbox).not.toHaveBeenCalled();
        expect(threads).not.toHaveBeenCalled();
    });

    it('refuses a person context that is somebody ELSE', async () => {
        const out = await getHomeBlocks(ctx, { requestId: 'r', userId: 'someone-else', email: 'x@example.test' }, NOW);
        expect(out.awaitingAnswer.state).toBe('off');
        expect(inbox).not.toHaveBeenCalled();
    });

    it('does NOT depend on the EXCHANGE module (P8.4) — no module is consulted at all', async () => {
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(out.awaitingAnswer.state).toBe('ok');
        expect(modules).not.toHaveBeenCalled();
    });
});

it('carries ONLY the two person blocks — no prices, no farm-today (owner ruling 2026-12-22)', async () => {
    const out = await getHomeBlocks(ctx, person(), NOW);
    expect(Object.keys(out).sort()).toEqual(['awaitingAnswer', 'generatedAt', 'topThreads']);
});

it('reports a failing block as UNAVAILABLE without failing the other', async () => {
    inbox.mockRejectedValue(new Error('db down'));
    const out = await getHomeBlocks(ctx, person(), NOW);
    expect(out.awaitingAnswer).toEqual({ state: 'unavailable', items: [], truncated: false });
    expect(out.topThreads.state).toBe('ok');
});

describe('topThreads', () => {
    it('maps the joined-channel read, and is OFF with the channels flag off', async () => {
        threads.mockResolvedValue([
            {
                post: { id: 'p1', kind: 'QUESTION', body: 'Кога?', replyCount: 4, createdAt: new Date('2026-12-19T00:00:00Z'), resolvedAt: null },
                channelId: 'ch1',
                channelNameBg: 'Пшеница',
                channelNameEn: 'Wheat',
            },
        ]);
        const on = await getHomeBlocks(ctx, person(), NOW);
        expect(threads).toHaveBeenCalledWith(expect.objectContaining({ userId: ctx.userId }), { now: NOW });
        expect(on.topThreads.items).toEqual([
            {
                postId: 'p1', channelId: 'ch1', channelNameBg: 'Пшеница', channelNameEn: 'Wheat',
                kind: 'QUESTION', body: 'Кога?', replyCount: 4, createdAt: '2026-12-19T00:00:00.000Z', resolved: false,
            },
        ]);

        threads.mockClear();
        flags.mockImplementation(async (key: string) => key !== 'social.channels');
        const off = await getHomeBlocks(ctx, person(), NOW);
        expect(off.topThreads.state).toBe('off');
        expect(threads).not.toHaveBeenCalled();
    });
});

it('refuses the MECHANISATOR persona outright', async () => {
    await expect(getHomeBlocks(makeRequestContext('MECHANISATOR'), null, NOW)).rejects.toMatchObject({
        code: 'OPERATOR_SCOPE',
    });
});
