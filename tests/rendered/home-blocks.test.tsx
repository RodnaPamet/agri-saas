/**
 * P10.4 — the two person blocks on «Табло» («Чакат отговор», «Активни
 * теми»), rendered at both viewports.
 *
 * WHAT each block holds is `getHomeBlocks`' decision (`tests/unit/home-blocks`).
 * This asserts the rendering contract: each state renders as itself — `off`
 * as NOTHING, `unavailable` as its notice and never as an empty list — and every row links to the screen it names.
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
        generatedAt: '2026-12-21T08:00:00.000Z',
        awaitingAnswer: {
            state: 'ok',
            items: [
                {
                    conversationId: 'c1',
                    lastMessageAt: '2026-12-20T10:00:00.000Z',
                    preview: 'Здравейте',
                    newestDeleted: false,
                    from: { displayName: 'Иван Петров', farmName: 'ЗК Победа' },
                },
            ],
            truncated: false,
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

    it('renders the two blocks and links every row to its screen', () => {
        render(<HomeBlocksView data={payload()} />);

        const awaiting = screen.getByRole('region', { name: 'awaiting.title' });
        expect(within(awaiting).getByRole('link', { name: /Здравейте/ })).toHaveAttribute(
            'href',
            '/t/acme/exchange/threads/dm/c1',
        );

        // Prices and today's work are deliberately NOT here: «Табло» already
        // has its own cards for both (owner ruling 2026-12-22).
        expect(screen.queryByRole('region', { name: 'prices.title' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'farmToday.title' })).not.toBeInTheDocument();

        const threads = screen.getByRole('region', { name: 'threads.title' });
        expect(within(threads).getByRole('link', { name: /Кога сеете\?/ })).toHaveAttribute(
            'href',
            '/t/acme/channels/ch1/posts/p1',
        );
    });

    it('says «Снимка» for a photo and «изтрито» for a deleted message', () => {
        const row = (conversationId: string, newestDeleted: boolean) => ({
            conversationId, newestDeleted, preview: null,
            lastMessageAt: '2026-12-20T10:00:00.000Z', from: { displayName: null, farmName: null },
        });
        render(<HomeBlocksView data={payload({
            awaitingAnswer: { state: 'ok', truncated: false, items: [row('photo', false), row('gone', true)] },
        })} />);
        const link = (id: string) => screen.getAllByRole('link').find((l) => l.getAttribute('href')?.endsWith(`dm/${id}`));
        expect(link('photo')).toHaveTextContent('photoAttachment');
        expect(link('gone')).toHaveTextContent('awaiting.noPreview');
    });

    it('names who is waiting: «name, farm», the one present, else the neutral label', () => {
        const row = (from: { displayName: string | null; farmName: string | null }) => ({
            conversationId: `c-${from.displayName ?? ''}-${from.farmName ?? ''}`,
            lastMessageAt: '2026-12-20T10:00:00.000Z',
            preview: 'Здравейте',
            newestDeleted: false,
            from,
        });
        render(
            <HomeBlocksView
                data={payload({
                    awaitingAnswer: {
                        state: 'ok',
                        truncated: false,
                        items: [
                            row({ displayName: 'Иван Петров', farmName: 'ЗК Победа' }),
                            row({ displayName: null, farmName: 'ЗК Победа' }),
                            row({ displayName: null, farmName: null }),
                        ],
                    },
                })}
            />,
        );
        const links = within(screen.getByRole('region', { name: 'awaiting.title' })).getAllByRole('listitem').map((li) => within(li).getByRole('link'));
        expect(links[0]).toHaveTextContent('authorNameAndFarm(Иван Петров,ЗК Победа)');
        expect(links[1]).toHaveTextContent(/^ЗК Победа/);
        expect(links[2]).toHaveTextContent(/^personUnknown/);
    });

    it('an OFF block renders nothing at all — not an empty card', () => {
        render(<HomeBlocksView data={payload({ awaitingAnswer: { state: 'off', items: [], truncated: false } })} />);
        expect(screen.queryByRole('region', { name: 'awaiting.title' })).not.toBeInTheDocument();
        // The control: the block that is on is still there.
        expect(screen.getByRole('region', { name: 'threads.title' })).toBeInTheDocument();
    });

    it('with BOTH blocks off, renders no container at all', () => {
        const { container } = render(
            <HomeBlocksView
                data={payload({
                    awaitingAnswer: { state: 'off', items: [], truncated: false },
                    topThreads: { state: 'off', items: [] },
                })}
            />,
        );
        expect(container).toBeEmptyDOMElement();
    });

    it('unavailable reads as itself, never as an empty list', () => {
        render(<HomeBlocksView data={payload({ topThreads: { state: 'unavailable', items: [] } })} />);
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
