/**
 * Rendered: «Полезно» on the feed and on the post page (#3858).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';
import { SWRConfig } from 'swr';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
    usePathname: () => '/',
    useSearchParams: () => new URLSearchParams(),
}));
const apiGet = jest.fn();
const apiPut = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPut: (...a: unknown[]) => apiPut(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
    apiPost: async () => ({}),
}));

import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { PostPermalinkClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/posts/[postId]/PostPermalinkClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';

import { restoreViewport, setViewport } from './viewport';

const post = (id: string, authorUserId: string, count: number, mine = false, over: object = {}) => ({
    id, authorUserId, author: { displayName: 'Иван', farmName: null, farmHandle: null }, body: `текст ${id}`,
    kind: 'POST', createdAt: '2026-12-20T09:00:00.000Z', deleted: false, resolvedAt: null, replyCount: 0,
    card: null, attachment: null, helpful: { count, mine }, ...over,
});
let joined = true;
let posts: ReturnType<typeof post>[] = [];

beforeEach(() => {
    joined = true;
    posts = [post('p1', 'other', 2), post('p2', 'other', 0), post('p3', 'me', 1), post('p4', 'me', 0)];
    apiPut.mockReset().mockResolvedValue({ count: 3, mine: true });
    apiDelete.mockReset().mockResolvedValue(undefined);
    apiGet.mockReset().mockImplementation(async (url: string) => {
        const { pathname } = new URL(url, 'https://x.test');
        if (pathname === '/api/social/profile') return { displayName: 'Аз', published: true };
        if (pathname === '/api/social/channels') {
            return { channels: [{ id: 'c1', key: 'crop:wheat', nameBg: 'П', nameEn: 'W', joined, banned: false }] };
        }
        if (pathname === '/api/social/channels/c1') return { posts, hasMore: false };
        return { post: posts[0], channelId: 'c1', parentPostId: null };
    });
});
afterEach(restoreViewport);

const mount = async (node: React.ReactNode) => {
    render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, focusThrottleInterval: 0, shouldRetryOnError: false }}>
            <TooltipProvider>{node}</TooltipProvider>
        </SWRConfig>,
    );
    await act(async () => undefined);
};
const feed = () => mount(<ChannelFeedClient tenantSlug="acme" channelId="c1" myUserId="me" />);
const row = (text: string) => screen.getByText(text).closest<HTMLElement>('[data-row-key]')!;
const button = (text: string) => within(row(text)).queryByRole('button', { name: /^Useful/ });
const press = (text: string) => act(async () => { fireEvent.click(button(text)!); });

describe.each(['mobile', 'desktop'] as const)('«Полезно» on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('counts a press at once, then what the server says', async () => {
        let answer: (v: unknown) => void = () => undefined;
        apiPut.mockReturnValue(new Promise((r) => { answer = r; }));
        await feed();
        expect(button('текст p2')).toHaveTextContent(/^Useful$/);
        await press('текст p1');
        expect(button('текст p1')).toHaveTextContent('Useful: 3');
        expect(button('текст p1')).toHaveAttribute('aria-pressed', 'true');
        await press('текст p1');
        expect(apiPut).toHaveBeenCalledTimes(1);
        expect(apiPut.mock.calls[0][0]).toBe('/api/social/channel-posts/p1/helpful');
        await act(async () => answer({ count: 7, mine: true }));
        expect(button('текст p1')).toHaveTextContent('Useful: 7');
    });

    it('a second press takes it back', async () => {
        posts = [post('p1', 'other', 1, true)];
        await feed();
        await press('текст p1');
        expect(apiDelete.mock.calls[0][0]).toBe('/api/social/channel-posts/p1/helpful');
        expect(button('текст p1')).toHaveTextContent(/^Useful$/);
        expect(button('текст p1')).toHaveAttribute('aria-pressed', 'false');
    });

    it('a refused press is undone, and says why', async () => {
        apiPut.mockRejectedValue(new ApiClientError('That channel is closed.', 'CHANNEL_ARCHIVED', 400));
        await feed();
        await press('текст p1');
        expect(screen.getByRole('alert')).toHaveTextContent('That channel is closed.');
        expect(button('текст p1')).toHaveTextContent('Useful: 2');
    });

    it('a later read wins over what was pressed here', async () => {
        await feed();
        await press('текст p1');
        posts = [post('p1', 'other', 9, true)];
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        await waitFor(() => expect(button('текст p1')).toHaveTextContent('Useful: 9'));
    });

    it('is a number and no button on my own post, and nothing at none', async () => {
        await feed();
        expect(button('текст p3')).toBeNull();
        expect(within(row('текст p3')).getByText('Useful: 1')).toBeInTheDocument();
        expect(within(row('текст p4')).queryByText(/Useful/)).toBeNull();
    });

    it('is a number and no button for somebody who has not joined', async () => {
        joined = false;
        await feed();
        expect(button('текст p1')).toBeNull();
        expect(within(row('текст p1')).getByText('Useful: 2')).toBeInTheDocument();
    });

    it('somebody who left can still take theirs back', async () => {
        joined = false;
        posts = [post('p1', 'other', 2, true)];
        await feed();
        await press('текст p1');
        expect(apiDelete).toHaveBeenCalledTimes(1);
        expect(within(row('текст p1')).getByText('Useful: 1')).toBeInTheDocument();
    });

    it('is not on a deleted post', async () => {
        posts = [post('p1', 'other', 2, false, { deleted: true, body: '', author: null })];
        await feed();
        expect(screen.queryByText(/Useful/)).toBeNull();
    });

    it('works on the post page too', async () => {
        await mount(<PostPermalinkClient tenantSlug="acme" channelId="c1" postId="p1" myUserId="me" />);
        await press('текст p1');
        expect(apiPut).toHaveBeenCalledWith('/api/social/channel-posts/p1/helpful', {});
        expect(button('текст p1')).toHaveTextContent('Useful: 3');
    });
});
