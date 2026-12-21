/**
 * P10.4 — `getHomeBlocks`: each block gated on its own, failing on its own,
 * and the honest states (`off` / `restricted` / `unavailable`) kept apart.
 *
 * Every dependency is mocked: this is the COMPOSITION (which reads run for
 * whom, and what a failure turns into). `tests/integration/p10-4-top-threads`
 * executes the channel read against a real database.
 */
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: jest.fn() }));
jest.mock('@/lib/billing/entitlements', () => ({ assertNotPastDueRestricted: jest.fn() }));
jest.mock('@/app-layer/usecases/inbox', () => ({ listInbox: jest.fn(), INBOX_PAGE_SIZE: 20 }));
jest.mock('@/app-layer/usecases/trends', () => ({
    getMarketReferences: jest.fn(),
    STALE_AFTER_DAYS: { zarnoborsa: 7, mzh: 21 },
}));
jest.mock('@/app-layer/usecases/farm-task', () => ({ listMyFarmTasks: jest.fn() }));
jest.mock('@/app-layer/usecases/journal', () => ({ listLogEntries: jest.fn() }));
jest.mock('@/app-layer/usecases/modules', () => ({ getEnabledModules: jest.fn() }));
jest.mock('@/app-layer/usecases/channels', () => ({ readTopThreads: jest.fn() }));

import { getHomeBlocks, isPriceStale } from '@/app-layer/usecases/home-blocks';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { listInbox } from '@/app-layer/usecases/inbox';
import { getMarketReferences } from '@/app-layer/usecases/trends';
import { listMyFarmTasks } from '@/app-layer/usecases/farm-task';
import { listLogEntries } from '@/app-layer/usecases/journal';
import { getEnabledModules } from '@/app-layer/usecases/modules';
import { readTopThreads } from '@/app-layer/usecases/channels';
import { codedForbidden } from '@/lib/errors/types';
import { makeRequestContext } from '../helpers/make-context';
import type { UserContext } from '@/app-layer/types';

const flags = isFeatureEnabled as jest.Mock;
const pastDue = assertNotPastDueRestricted as jest.Mock;
const inbox = listInbox as jest.Mock;
const refs = getMarketReferences as jest.Mock;
const tasks = listMyFarmTasks as jest.Mock;
const journal = listLogEntries as jest.Mock;
const modules = getEnabledModules as jest.Mock;
const threads = readTopThreads as jest.Mock;

// 10:00 in Sofia on 2026-12-21 (UTC+2 in winter).
const NOW = new Date('2026-12-21T08:00:00Z');

const ctx = makeRequestContext('OWNER');
const person = (): UserContext => ({ requestId: 'r', userId: ctx.userId, email: 'p@example.test' });

beforeEach(() => {
    for (const m of [flags, pastDue, inbox, refs, tasks, journal, modules, threads]) m.mockReset();
    flags.mockResolvedValue(true);
    pastDue.mockResolvedValue(undefined);
    inbox.mockResolvedValue({ items: [], hasMore: false, nextCursor: null });
    refs.mockResolvedValue(new Map());
    tasks.mockResolvedValue([]);
    journal.mockResolvedValue([]);
    modules.mockResolvedValue(['JOURNAL']);
    threads.mockResolvedValue([]);
});

describe('awaitingAnswer', () => {
    it('keeps only DM requests awaiting the caller, from the DM half only', async () => {
        inbox.mockResolvedValue({
            items: [
                { source: 'dm', id: 'c1', lastMessageAt: new Date('2026-12-20T10:00:00Z'), awaitingMyAnswer: true, title: 'Здравейте' },
                { source: 'dm', id: 'c2', lastMessageAt: new Date('2026-12-20T09:00:00Z'), awaitingMyAnswer: false, title: 'x' },
            ],
            hasMore: true,
            nextCursor: 'n',
        });
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(inbox).toHaveBeenCalledWith(expect.objectContaining({ userId: ctx.userId }), { sources: ['dm'], limit: 20 });
        expect(out.awaitingAnswer).toEqual({
            state: 'ok',
            items: [{ conversationId: 'c1', lastMessageAt: '2026-12-20T10:00:00.000Z', preview: 'Здравейте' }],
            truncated: true,
        });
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

    it('does NOT depend on the EXCHANGE module (P8.4)', async () => {
        modules.mockResolvedValue([]);
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(out.awaitingAnswer.state).toBe('ok');
    });
});

describe('prices', () => {
    it('dates every price and marks a stale one, naming crops with none', async () => {
        refs.mockResolvedValue(
            new Map([
                ['wheat', { commodity: 'wheat', pricePerTonne: 190, currency: 'EUR', observedAt: '2026-12-20', source: 'zarnoborsa' }],
                ['maize', { commodity: 'maize', pricePerTonne: 170, currency: 'EUR', observedAt: '2026-11-19', source: 'zarnoborsa' }],
            ]),
        );
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(out.prices.state).toBe('ok');
        expect(out.prices.items.map((p) => [p.commodity, p.stale])).toEqual([
            ['wheat', false],
            ['maize', true],
        ]);
        expect(out.prices.missing).toEqual(['barley', 'sunflower']);
    });

    it('is RESTRICTED for a PAST_DUE farm, and the other blocks still load', async () => {
        pastDue.mockRejectedValue(codedForbidden('PAST_DUE_RESTRICTED', 'Account payment is outstanding.'));
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(out.prices).toEqual({ state: 'restricted', items: [], missing: [] });
        expect(refs).not.toHaveBeenCalled();
        expect(out.farmToday.state).toBe('ok');
    });

    it('is UNAVAILABLE when the read fails — never an empty ok', async () => {
        refs.mockRejectedValue(new Error('db down'));
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(out.prices.state).toBe('unavailable');
        expect(out.awaitingAnswer.state).toBe('ok');
    });

    it('isPriceStale uses the source window, and the default for an unknown source', () => {
        expect(isPriceStale('zarnoborsa', '2026-12-15', NOW)).toBe(false);
        expect(isPriceStale('zarnoborsa', '2026-12-13', NOW)).toBe(true);
        expect(isPriceStale('unknown', '2026-12-01', NOW)).toBe(false);
        expect(isPriceStale('unknown', '2026-11-20', NOW)).toBe(true);
        expect(isPriceStale('zarnoborsa', 'not-a-date', NOW)).toBe(true);
    });
});

describe('farmToday', () => {
    it('counts open work due today and overdue on the SOFIA day, farm-wide', async () => {
        tasks.mockResolvedValue([
            // Sofia 2026-12-20 — overdue.
            { id: 't1', title: 'Пръскане', status: 'OPEN', dueAt: new Date('2026-12-20T12:00:00Z') },
            // 23:30 Sofia on 2026-12-21 = 21:30Z — today, though a UTC day would agree.
            { id: 't2', title: 'Сеитба', status: 'OPEN', dueAt: new Date('2026-12-21T21:30:00Z') },
            // 00:30 Sofia on 2026-12-22 = 22:30Z on the 21st — TOMORROW in Sofia.
            { id: 't3', title: 'Утре', status: 'OPEN', dueAt: new Date('2026-12-21T22:30:00Z') },
            { id: 't4', title: 'Без срок', status: 'OPEN', dueAt: null },
        ]);
        const out = await getHomeBlocks(ctx, person(), NOW);
        expect(tasks).toHaveBeenCalledWith(ctx, { scope: 'all', openOnly: true });
        expect(out.today).toBe('2026-12-21');
        expect(out.farmToday.tasks.dueToday).toBe(1);
        expect(out.farmToday.tasks.overdue).toBe(1);
        expect(out.farmToday.tasks.items.map((t) => [t.id, t.overdue])).toEqual([
            ['t1', true],
            ['t2', false],
        ]);
    });

    it('reads the journal for today only with JOURNAL on, and reports OFF without it', async () => {
        journal.mockResolvedValue([
            { id: 'j1', type: 'ACTIVITY', title: 'Оглед', occurredAt: new Date('2026-12-21T07:00:00Z') },
            { id: 'j2', type: 'ACTIVITY', title: 'Вчера', occurredAt: new Date('2026-12-20T20:00:00Z') },
        ]);
        const on = await getHomeBlocks(ctx, person(), NOW);
        expect(journal).toHaveBeenCalledWith(ctx, {
            occurredFrom: '2026-12-20T22:00:00.000Z',
            occurredTo: '2026-12-21T22:00:00.000Z',
        });
        expect(on.farmToday.journal).toEqual({
            state: 'ok',
            count: 1,
            items: [{ id: 'j1', type: 'ACTIVITY', title: 'Оглед', occurredAt: '2026-12-21T07:00:00.000Z' }],
        });

        journal.mockClear();
        modules.mockResolvedValue([]);
        const off = await getHomeBlocks(ctx, person(), NOW);
        expect(off.farmToday.journal.state).toBe('off');
        expect(journal).not.toHaveBeenCalled();
    });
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
