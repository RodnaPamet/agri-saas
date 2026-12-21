/**
 * P10.4 — the «Начало» blocks on «Табло», rendered at both viewports.
 *
 * WHAT each block holds is `getHomeBlocks`' decision (`tests/unit/home-blocks`).
 * This asserts the rendering contract: each state renders as itself — `off`
 * as NOTHING, `restricted` and `unavailable` as their notices and never as an
 * empty list — and every row links to the screen it names.
 */
import { render, screen, within } from '@testing-library/react';

jest.mock('@/lib/tenant-context-provider', () => {
    const href = (path: string) => `/t/acme${path}`;
    return {
        useTenantHref: () => href,
        useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
        useTenantContext: () => ({ tenantSlug: 'acme' }),
    };
});
jest.mock('next-intl', () => {
    const t = (key: string, params?: Record<string, unknown>) =>
        params ? `${key}(${Object.values(params).join(',')})` : key;
    return { useLocale: () => 'bg', useTranslations: () => t };
});

import { HomeBlocksView } from '@/app/t/[tenantSlug]/(app)/dashboard/HomeBlocks';
import type { HomeBlocks } from '@/app-layer/usecases/home-blocks';
import { restoreViewport, setViewport } from './viewport';

function payload(over: Partial<HomeBlocks> = {}): HomeBlocks {
    return {
        today: '2026-12-21',
        generatedAt: '2026-12-21T08:00:00.000Z',
        awaitingAnswer: {
            state: 'ok',
            items: [{ conversationId: 'c1', lastMessageAt: '2026-12-20T10:00:00.000Z', preview: 'Здравейте' }],
            truncated: false,
        },
        prices: {
            state: 'ok',
            items: [
                { commodity: 'wheat', pricePerTonne: 190, currency: 'EUR', observedAt: '2026-12-20', source: 'zarnoborsa', stale: false },
                { commodity: 'maize', pricePerTonne: 170, currency: 'EUR', observedAt: '2026-11-19', source: 'zarnoborsa', stale: true },
            ],
            missing: ['barley'],
        },
        farmToday: {
            state: 'ok',
            tasks: {
                dueToday: 1,
                overdue: 1,
                items: [
                    { id: 't1', title: 'Пръскане', status: 'OPEN', dueAt: '2026-12-20T12:00:00.000Z', overdue: true },
                    { id: 't2', title: 'Сеитба', status: 'OPEN', dueAt: '2026-12-21T12:00:00.000Z', overdue: false },
                ],
            },
            journal: { state: 'ok', count: 2, items: [] },
        },
        topThreads: {
            state: 'ok',
            items: [
                {
                    postId: 'p1', channelId: 'ch1', channelNameBg: 'Пшеница', channelNameEn: 'Wheat',
                    kind: 'QUESTION', body: 'Кога сеете?', replyCount: 4,
                    createdAt: '2026-12-19T00:00:00.000Z', resolved: false,
                },
            ],
        },
        ...over,
    };
}

afterEach(restoreViewport);

describe.each(['mobile', 'desktop'] as const)('HomeBlocksView at %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('renders the four blocks and links every row to its screen', () => {
        render(<HomeBlocksView data={payload()} />);

        const awaiting = screen.getByRole('region', { name: 'awaiting.title' });
        expect(within(awaiting).getByRole('link', { name: /Здравейте/ })).toHaveAttribute(
            'href',
            '/t/acme/exchange/threads/dm/c1',
        );

        const prices = screen.getByRole('region', { name: 'prices.title' });
        expect(within(prices).getByText('commodities.wheat')).toBeInTheDocument();
        // A stale price is SHOWN, dated and marked — never hidden.
        expect(within(prices).getAllByText(/prices\.asOf/)).toHaveLength(2);
        expect(within(prices).getAllByText('prices.stale')).toHaveLength(1);
        expect(within(prices).getByText('prices.missing(commodities.barley)')).toBeInTheDocument();

        const today = screen.getByRole('region', { name: 'farmToday.title' });
        expect(within(today).getByText('farmToday.taskCounts(1,1)')).toBeInTheDocument();
        expect(within(today).getByRole('link', { name: /Пръскане/ })).toHaveAttribute('href', '/t/acme/farm-tasks/t1');
        expect(within(today).getByText('farmToday.overdue')).toBeInTheDocument();
        expect(within(today).getByRole('link', { name: 'farmToday.journalCount(2)' })).toHaveAttribute(
            'href',
            '/t/acme/journal',
        );

        const threads = screen.getByRole('region', { name: 'threads.title' });
        expect(within(threads).getByRole('link', { name: /Кога сеете\?/ })).toHaveAttribute(
            'href',
            '/t/acme/channels/ch1/posts/p1',
        );
    });

    it('an OFF block renders nothing at all — not an empty card', () => {
        render(
            <HomeBlocksView
                data={payload({
                    awaitingAnswer: { state: 'off', items: [], truncated: false },
                    topThreads: { state: 'off', items: [] },
                    farmToday: {
                        ...payload().farmToday,
                        journal: { state: 'off', count: 0, items: [] },
                    },
                })}
            />,
        );
        expect(screen.queryByRole('region', { name: 'awaiting.title' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'threads.title' })).not.toBeInTheDocument();
        expect(screen.queryByText(/farmToday\.journalCount/)).not.toBeInTheDocument();
        // The control: the blocks that are on are still there.
        expect(screen.getByRole('region', { name: 'prices.title' })).toBeInTheDocument();
        expect(screen.getByRole('region', { name: 'farmToday.title' })).toBeInTheDocument();
    });

    it('restricted and unavailable read as themselves, never as an empty list', () => {
        render(
            <HomeBlocksView
                data={payload({
                    prices: { state: 'restricted', items: [], missing: [] },
                    topThreads: { state: 'unavailable', items: [] },
                })}
            />,
        );
        const prices = screen.getByRole('region', { name: 'prices.title' });
        expect(within(prices).getByText('restricted')).toBeInTheDocument();
        expect(within(prices).queryByText('prices.empty')).not.toBeInTheDocument();
        const threads = screen.getByRole('region', { name: 'threads.title' });
        expect(within(threads).getByText('unavailable')).toBeInTheDocument();
        expect(within(threads).queryByText('threads.empty')).not.toBeInTheDocument();
    });

    it('an ok block with nothing in it says so', () => {
        render(
            <HomeBlocksView
                data={payload({
                    awaitingAnswer: { state: 'ok', items: [], truncated: true },
                    topThreads: { state: 'ok', items: [] },
                })}
            />,
        );
        expect(screen.getByText('awaiting.empty')).toBeInTheDocument();
        expect(screen.getByText('awaiting.truncated')).toBeInTheDocument();
        expect(screen.getByText('threads.empty')).toBeInTheDocument();
    });
});
