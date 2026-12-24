/**
 * Rendered: «Канали» on the web says what is unread and what is muted, marks a
 * channel read, mutes it, and searches it (#3857).
 */
import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const apiGet = jest.fn();
const apiPost = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (url: string) => apiGet(url),
    apiPost: (url: string, body: unknown) => apiPost(url, body),
    apiDelete: (url: string) => apiDelete(url),
}));

const toastError = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToast: () => ({ error: toastError, success: jest.fn(), info: jest.fn(), warning: jest.fn() }),
}));

import { ChannelsDirectoryClient } from '@/app/t/[tenantSlug]/(app)/channels/ChannelsDirectoryClient';
import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { mobileOnly } from './viewport';

const DIR = '/api/social/channels';
const FEED = '/api/social/channels/c1';
const READ = '/api/social/channels/c1/read';
const MUTE = '/api/social/channels/c1/mute';

type Row = Record<string, unknown>;
const channel = (over: Row = {}): Row => ({
    id: 'c1', key: 'crop:wheat', nameBg: 'Пшеница', nameEn: 'Wheat', kind: 'CROP',
    memberCount: 3, slowModeSeconds: 0, joined: true, banned: false,
    muted: false, unreadCount: 2, ...over,
});
const post = (id: string, createdAt: string, over: Row = {}): Row => ({
    id, authorUserId: 'u-other', author: { displayName: null, farmName: 'ЗК Победа' },
    body: `текст ${id}`, kind: 'POST', createdAt, deleted: false, resolvedAt: null,
    replyCount: 0, card: null, attachment: null, ...over,
});

/** What the server holds; `apiGet` answers from it. */
let server: { channels: Row[]; posts: Row[]; search: (url: URL) => unknown };

let hidden = false;
function setHidden(next: boolean) {
    hidden = next;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}

beforeAll(() => {
    mobileOnly('nothing here has a viewport branch, and a phone is where channels are read');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', {
        configurable: true, get: () => (hidden ? 'hidden' : 'visible'),
    });
});

beforeEach(() => {
    hidden = false;
    [apiGet, apiPost, apiDelete, toastError].forEach((m) => m.mockReset());
    server = {
        channels: [channel()],
        posts: [post('p2', '2026-11-10T10:00:00.000Z'), post('p1', '2026-11-10T09:00:00.000Z')],
        search: () => ({ hits: [], hasMore: false, scope: 'joined' }),
    };
    apiGet.mockImplementation(async (url: string) => {
        if (url === DIR) return { channels: server.channels.map((c) => ({ ...c })) };
        if (url.startsWith('/api/social/channel-search')) {
            return server.search(new URL(url, 'http://x'));
        }
        if (url.startsWith(FEED)) return { posts: server.posts.map((p) => ({ ...p })), hasMore: false };
        return { displayName: 'Иван Петров', published: true };
    });
    apiPost.mockResolvedValue({});
    apiDelete.mockResolvedValue(undefined);
});

/** One cache for as long as it is mounted, as the application has. */
function App({ children, dedupe = 0 }: { children: React.ReactNode; dedupe?: number }) {
    const [value] = React.useState(() => {
        const cache = new Map();
        return {
            provider: () => cache, dedupingInterval: dedupe, focusThrottleInterval: 0, shouldRetryOnError: false,
        };
    });
    return <SWRConfig value={value}><TooltipProvider>{children}</TooltipProvider></SWRConfig>;
}
const mount = (ui: React.ReactElement) => render(<App>{ui}</App>);
const directory = () => mount(<ChannelsDirectoryClient tenantSlug="acme" />);
const feed = () => mount(<ChannelFeedClient tenantSlug="acme" channelId="c1" myUserId="u-me" />);
const reads = () => apiPost.mock.calls.filter(([url]) => url === READ).length;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
/** A focus is one of the moments the feed is read again. */
const refetch = async () => {
    act(() => { window.dispatchEvent(new Event('focus')); });
    await settle();
};

describe('the directory', () => {
    const row = async (name: string) => (await screen.findByRole('link', { name: new RegExp(name) }));

    it('says how many posts are unread, only where there are any', async () => {
        server.channels = [
            channel({ id: 'a', nameEn: 'Wheat', unreadCount: 7 }),
            channel({ id: 'b', nameEn: 'Barley', unreadCount: 0 }),
            channel({ id: 'c', nameEn: 'Maize', joined: false, unreadCount: null, muted: null }),
            // Nothing marks it read for them, so a count would stand for ever.
            channel({ id: 'd', nameEn: 'Rye', banned: true, unreadCount: 4 }),
        ];
        directory();
        expect(await row('Wheat')).toHaveTextContent('unread: 7');
        expect(await row('Barley')).not.toHaveTextContent('unread');
        expect(await row('Maize')).not.toHaveTextContent('unread');
        expect(await row('Rye')).not.toHaveTextContent('unread');
    });

    it('says which channels are muted', async () => {
        server.channels = [
            channel({ id: 'a', nameEn: 'Wheat', muted: true }),
            channel({ id: 'b', nameEn: 'Barley', muted: false }),
        ];
        directory();
        expect(await row('Wheat')).toHaveTextContent('Notifications off');
        expect(await row('Barley')).not.toHaveTextContent('Notifications off');
    });
});

describe('marking a channel read', () => {
    it('a member who is shown the newest page marks it read, once', async () => {
        feed();
        await screen.findByText('текст p2');
        await waitFor(() => expect(reads()).toBe(1));
        await refetch();
        await refetch();
        expect(reads()).toBe(1);
    });

    it('marks again only for a post newer than the last one marked', async () => {
        feed();
        await waitFor(() => expect(reads()).toBe(1));
        // The newest one goes away: nothing new to read.
        server.posts = [post('p1', '2026-11-10T09:00:00.000Z')];
        await refetch();
        expect(reads()).toBe(1);
        server.posts = [post('p3', '2026-11-10T11:00:00.000Z'), ...server.posts];
        await refetch();
        await screen.findByText('текст p3');
        await waitFor(() => expect(reads()).toBe(2));
    });

    it('never while the page is hidden; once it is looked at, yes', async () => {
        hidden = true;
        feed();
        await screen.findByText('текст p2');
        await settle();
        expect(reads()).toBe(0);
        setHidden(false);
        await waitFor(() => expect(reads()).toBe(1));
    });

    it.each([
        ['somebody who has not joined', { joined: false, unreadCount: null, muted: null }],
        ['somebody banned', { banned: true }],
    ])('never for %s', async (_who, over) => {
        server.channels = [channel(over)];
        feed();
        await screen.findByText('текст p2');
        await settle();
        expect(reads()).toBe(0);
    });

    it('a failed mark is tried again when the feed is next read', async () => {
        apiPost.mockRejectedValueOnce(new Error('offline'));
        feed();
        await waitFor(() => expect(reads()).toBe(1));
        await refetch();
        await waitFor(() => expect(reads()).toBe(2));
    });

    it('an answer kept from before marks nothing until the server has answered', async () => {
        let answer: (v: unknown) => void = () => {};
        const ui = (key: string) => (
            <App><ChannelFeedClient key={key} tenantSlug="acme" channelId="c1" myUserId="u-me" /></App>
        );
        const { rerender } = render(ui('one'));
        await waitFor(() => expect(reads()).toBe(1));
        const answerNow = apiGet.getMockImplementation()!;
        apiGet.mockImplementation((url: string) => (
            url === FEED ? new Promise((r) => { answer = r; }) : answerNow(url)));
        rerender(ui('two'));
        await screen.findByText('текст p2');
        await settle();
        // Posts may have come since; the cursor is «now», so it must wait.
        expect(reads()).toBe(1);
        await act(async () => { answer({ posts: server.posts, hasMore: false }); });
        await waitFor(() => expect(reads()).toBe(2));
    });

    it('the directory then shows nothing unread, without asking the server first', async () => {
        const ui = (page: React.ReactElement) => <App dedupe={60_000}>{page}</App>;
        const { rerender } = render(ui(
            <ChannelFeedClient tenantSlug="acme" channelId="c1" myUserId="u-me" />));
        await waitFor(() => expect(reads()).toBe(1));
        await settle();
        rerender(ui(<ChannelsDirectoryClient tenantSlug="acme" />));
        expect(await screen.findByRole('link', { name: /Wheat/ })).not.toHaveTextContent('unread');
    });
});

describe('«Без известия»', () => {
    const toggle = () => screen.findByRole('switch', { name: 'Notifications off' });

    it('shows what the server holds, and says what it stops', async () => {
        server.channels = [channel({ muted: true })];
        feed();
        expect(await toggle()).toBeChecked();
        expect(await toggle()).toHaveAccessibleDescription(/mentions you or replies to you in this channel/);
    });

    it('mutes with POST and unmutes with DELETE', async () => {
        apiPost.mockImplementation(async (url: string) => {
            if (url === MUTE) server.channels = [channel({ muted: true })];
            return {};
        });
        apiDelete.mockImplementation(async () => { server.channels = [channel({ muted: false })]; });
        feed();
        fireEvent.click(await toggle());
        await waitFor(() => expect(apiPost).toHaveBeenCalledWith(MUTE, {}));
        await waitFor(async () => expect(await toggle()).toBeEnabled());
        expect(await toggle()).toBeChecked();

        fireEvent.click(await toggle());
        await waitFor(() => expect(apiDelete).toHaveBeenCalledWith(MUTE));
        await waitFor(async () => expect(await toggle()).toBeEnabled());
        expect(await toggle()).not.toBeChecked();
        expect(toastError).not.toHaveBeenCalled();
    });

    it('a refused change goes back and says so', async () => {
        apiPost.mockImplementation(async (url: string) => {
            if (url === MUTE) throw new Error('offline');
            return {};
        });
        feed();
        fireEvent.click(await toggle());
        await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
        expect(await toggle()).not.toBeChecked();
        expect(await toggle()).toBeEnabled();
    });

    it.each([
        ['somebody who has not joined', { joined: false, unreadCount: null, muted: null }],
        ['somebody banned', { banned: true }],
    ])('is not offered to %s', async (_who, over) => {
        server.channels = [channel(over)];
        feed();
        await screen.findByText('текст p2');
        await settle();
        expect(screen.queryByRole('switch')).toBeNull();
    });
});

describe('search', () => {
    const hit = (id: string, createdAt: string, over: Row = {}) => ({
        post: post(id, createdAt, over), channelId: 'c1', channelNameBg: 'Пшеница', channelNameEn: 'Wheat',
    });
    const searches = () => apiGet.mock.calls.map(([u]) => String(u))
        .filter((u) => u.startsWith('/api/social/channel-search'))
        .map((u) => new URL(u, 'http://x').searchParams);
    const box = () => screen.getByRole('searchbox', { name: 'Search channels' });
    const type = (value: string) => fireEvent.change(box(), { target: { value } });

    it('asks once for the words as they end up, in my channels', async () => {
        server.search = () => ({ hits: [hit('p9', '2026-11-10T10:00:00.000Z')], hasMore: false, scope: 'joined' });
        directory();
        await screen.findByRole('link', { name: /Wheat/ });
        type('р');
        type('ръжд');
        type('  ръжда ');
        const found = await screen.findByRole('link', { name: /текст p9/ });
        expect(found).toHaveAttribute('href', '/t/acme/channels/c1/posts/p9');
        expect(found).toHaveTextContent('Wheat');
        expect(found).toHaveTextContent('ЗК Победа');
        expect(searches().map((p) => [p.get('q'), p.get('scope')])).toEqual([['ръжда', 'joined']]);
        expect(screen.getByText('In my channels, newest first')).toBeInTheDocument();
        // Results stand in for the channels; clearing brings them back.
        expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
        type('');
        expect(await screen.findByRole('button', { name: 'Leave' })).toBeInTheDocument();
    });

    it('one letter is not sent: the route refuses it', async () => {
        directory();
        await screen.findByRole('link', { name: /Wheat/ });
        type('р');
        expect(await screen.findByText('Type at least 2 letters.')).toBeInTheDocument();
        await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
        expect(searches()).toHaveLength(0);
        expect(box()).toHaveAttribute('maxLength', '100');
    });

    it('all channels, when asked, and the line above says which was searched', async () => {
        server.search = (u) => {
            const scope = u.searchParams.get('scope');
            return u.searchParams.get('before')
                ? { hits: [hit(`older-${scope}`, '2026-11-01T10:00:00.000Z')], hasMore: false, scope }
                : { hits: [hit(`in-${scope}`, '2026-11-10T10:00:00.000Z')], hasMore: true, scope };
        };
        directory();
        type('ръжда');
        await screen.findByText('текст in-joined');
        fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
        await screen.findByText('текст older-joined');
        fireEvent.click(screen.getByRole('radio', { name: 'All channels' }));
        await screen.findByText('текст in-all');
        expect(screen.queryByText(/joined/)).toBeNull();
        expect(screen.getByRole('button', { name: 'Show older' })).toBeInTheDocument();
        expect(screen.getByText('In all channels, newest first')).toBeInTheDocument();
    });

    it('nothing found is not an error, and an error is not nothing found', async () => {
        directory();
        type('ръжда');
        expect(await screen.findByText('No posts with these words.')).toBeInTheDocument();
        server.search = () => { throw new Error('down'); };
        type('пепел');
        const alert = await screen.findByText('The search did not work. Try again.');
        expect(alert).toBeInTheDocument();
        expect(screen.queryByText('No posts with these words.')).toBeNull();
        server.search = () => ({ hits: [hit('p9', '2026-11-10T10:00:00.000Z')], hasMore: false, scope: 'joined' });
        fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
        expect(await screen.findByText('текст p9')).toBeInTheDocument();
    });

    it('older ones: from the last one shown, each once, and a failure keeps what is there', async () => {
        const T = '2026-11-10T10:00:00.000Z';
        let down = true;
        server.search = (u) => {
            if (!u.searchParams.get('before')) return { hits: [hit('b', T), hit('a', T)], hasMore: true, scope: 'joined' };
            if (down) throw new Error('down');
            return { hits: [hit('a', T), hit('old', '2026-11-01T10:00:00.000Z')], hasMore: false, scope: 'joined' };
        };
        directory();
        type('ръжда');
        await screen.findByText('текст a');
        const more = () => screen.getByRole('button', { name: 'Show older' });
        fireEvent.click(more());
        expect(await screen.findByRole('alert')).toHaveTextContent('The older posts could not be loaded. Try again.');
        expect(screen.getByText('текст a')).toBeInTheDocument();
        down = false;
        fireEvent.click(more());
        await screen.findByText('текст old');
        expect(searches().at(-1)!.get('before')).toBe(T);
        expect(searches().at(-1)!.get('beforeId')).toBe('a');
        expect(screen.getAllByRole('link', { name: /текст/ })).toHaveLength(3);
        expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
        expect(screen.queryByRole('alert')).toBeNull();
    });
});
