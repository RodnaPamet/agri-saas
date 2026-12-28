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

// The address the page was opened at, as the router reads it on a mount.
jest.mock('next/navigation', () => ({
    ...jest.requireActual('next/navigation'),
    useSearchParams: () => new URLSearchParams(window.location.search),
}));

import { ChannelsDirectoryClient } from '@/app/t/[tenantSlug]/(app)/channels/ChannelsDirectoryClient';
import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { mobileOnly } from './viewport';

const DIR = '/api/social/channels?tenantSlug=acme';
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

/** Whether the end of the newest post is on the screen; jsdom lays nothing out. */
let endInView = true;
const observers = new Map<object, () => void>();
class ObserverStub {
    private readonly els = new Set<Element>();
    constructor(private readonly cb: (e: unknown[]) => void) {}
    private readonly tell = () => {
        this.els.forEach((target) => this.cb([{ target, isIntersecting: endInView }]));
    };
    observe(el: Element) { this.els.add(el); observers.set(this, this.tell); this.tell(); }
    unobserve(el: Element) { this.els.delete(el); }
    disconnect() { this.els.clear(); observers.delete(this); }
    takeRecords() { return []; }
}
function scrollToEnd(there: boolean) {
    endInView = there;
    act(() => { [...observers.values()].forEach((tell) => tell()); });
}
const resizers = new Set<() => void>();
class ResizeStub {
    constructor(private readonly cb: () => void) {}
    observe() { resizers.add(this.cb); }
    unobserve() {}
    disconnect() { resizers.delete(this.cb); }
}
const resized = () => act(() => { [...resizers].forEach((tell) => tell()); });
const scrolledTo = jest.fn();
const nativeObserver = window.IntersectionObserver;
const nativeResize = window.ResizeObserver;
const nativeScroll = Element.prototype.scrollIntoView;

beforeAll(() => {
    window.IntersectionObserver = ObserverStub as unknown as typeof IntersectionObserver;
    window.ResizeObserver = ResizeStub as unknown as typeof ResizeObserver;
    // The row it asked for, by its post id.
    Element.prototype.scrollIntoView = function (this: Element) {
        scrolledTo(this.closest('[data-row-key]')?.getAttribute('data-row-key'));
    };
    mobileOnly('nothing here has a viewport branch, and a phone is where channels are read');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(document, 'visibilityState', {
        configurable: true, get: () => (hidden ? 'hidden' : 'visible'),
    });
});

afterAll(() => {
    window.IntersectionObserver = nativeObserver;
    window.ResizeObserver = nativeResize;
    Element.prototype.scrollIntoView = nativeScroll;
});

beforeEach(() => {
    hidden = false;
    endInView = true;
    window.history.replaceState(null, '', '/t/acme/channels');
    [apiGet, apiPost, apiDelete, toastError, scrolledTo].forEach((m) => m.mockReset());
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

    it('opens at the newest post', async () => {
        feed();
        await screen.findByText('текст p2');
        expect(scrolledTo).toHaveBeenLastCalledWith('p2');
    });

    it('a reader at the end follows a new post; one who scrolled up is left alone', async () => {
        feed();
        await screen.findByText('текст p2');
        server.posts = [post('p3', '2026-11-10T11:00:00.000Z'), ...server.posts];
        await refetch();
        expect(scrolledTo).toHaveBeenLastCalledWith('p3');
        scrollToEnd(false);
        scrolledTo.mockClear();
        server.posts = [post('p4', '2026-11-10T12:00:00.000Z'), ...server.posts];
        await refetch();
        await screen.findByText('текст p4');
        expect(scrolledTo).not.toHaveBeenCalled();
    });

    it('stays at the end when something else takes the room, unless scrolled up', async () => {
        feed();
        await screen.findByText('текст p2');
        await settle();
        scrolledTo.mockClear();
        // The question about a display name appears above the composer.
        resized();
        expect(scrolledTo).toHaveBeenLastCalledWith('p2');
        scrollToEnd(false);
        scrolledTo.mockClear();
        resized();
        expect(scrolledTo).not.toHaveBeenCalled();
    });

    it('never while the newest post is off the screen; once scrolled to, yes', async () => {
        endInView = false;
        feed();
        await screen.findByText('текст p2');
        await refetch();
        expect(reads()).toBe(0);
        scrollToEnd(true);
        await waitFor(() => expect(reads()).toBe(1));
    });

    it('an old answer is read again before it is marked', async () => {
        const order: string[] = [];
        endInView = false;
        feed();
        await screen.findByText('текст p2');
        await settle();
        const get = apiGet.getMockImplementation()!;
        apiGet.mockImplementation((url: string) => { if (url === FEED) order.push('GET'); return get(url); });
        apiPost.mockImplementation(async (url: string) => { if (url === READ) order.push('POST'); return {}; });
        // Scrolled to the end twenty seconds after the feed was read.
        const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
        try {
            scrollToEnd(true);
            await waitFor(() => expect(reads()).toBe(1));
        } finally {
            now.mockRestore();
        }
        expect(order).toEqual(['GET', 'POST']);
    });

    it('a page looked at after a while waits for a new read, and a failed one marks nothing', async () => {
        hidden = true;
        feed();
        await screen.findByText('текст p2');
        await settle();
        const get = apiGet.getMockImplementation()!;
        let fail: (e: Error) => void = () => {};
        apiGet.mockImplementation((url: string) => (
            url === FEED ? new Promise((_r, no) => { fail = no; }) : get(url)));
        setHidden(false);
        await settle();
        expect(reads()).toBe(0);
        await act(async () => { fail(new Error('offline')); });
        await settle();
        expect(reads()).toBe(0);
        apiGet.mockImplementation(get);
        await refetch();
        await waitFor(() => expect(reads()).toBe(1));
    });

    it('a page with nothing on it is marked too, once: its count can be above zero', async () => {
        server.posts = [];
        server.channels = [channel({ unreadCount: 4 })];
        feed();
        await screen.findByText('Nothing has been posted in this channel yet.');
        await waitFor(() => expect(reads()).toBe(1));
        await refetch();
        expect(reads()).toBe(1);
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
        await waitFor(async () => expect(await toggle()).not.toHaveAttribute('aria-disabled'));
        expect(await toggle()).toBeChecked();

        fireEvent.click(await toggle());
        await waitFor(() => expect(apiDelete).toHaveBeenCalledWith(MUTE));
        await waitFor(async () => expect(await toggle()).not.toHaveAttribute('aria-disabled'));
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
        expect(await toggle()).not.toHaveAttribute('aria-disabled');
    });

    it('keeps the keyboard focus while it saves, and takes one press at a time', async () => {
        let done: () => void = () => {};
        apiPost.mockImplementation((url: string) => (
            url === MUTE ? new Promise<void>((r) => { done = r; }) : Promise.resolve({})));
        feed();
        const button = await toggle();
        button.focus();
        fireEvent.click(button);
        // A disabled control loses the focus in a browser, and does not get it back.
        expect(button).toBeEnabled();
        expect(button).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(button);
        expect(apiDelete).not.toHaveBeenCalled();
        expect(apiPost.mock.calls.filter(([u]) => u === MUTE)).toHaveLength(1);
        await act(async () => { done(); });
        expect(button).toHaveFocus();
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
        const nothing = await screen.findByText('No posts with these words.');
        expect(nothing.closest('[role=status]')).not.toBeNull();
        server.search = () => { throw new Error('down'); };
        type('пепел');
        const alert = await screen.findByText('The search did not work. Try again.');
        expect(alert).toBeInTheDocument();
        expect(screen.queryByText('No posts with these words.')).toBeNull();
        server.search = () => ({ hits: [hit('p9', '2026-11-10T10:00:00.000Z')], hasMore: false, scope: 'joined' });
        fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
        expect(await screen.findByText('текст p9')).toBeInTheDocument();
    });

    it('coming back from a post finds the same words, channels and older posts', async () => {
        const T = '2026-11-10T10:00:00.000Z';
        let gone = false;
        server.search = (u) => {
            const scope = u.searchParams.get('scope');
            if (!u.searchParams.get('before')) return { hits: [hit('new', T)], hasMore: true, scope };
            return { hits: gone ? [] : [hit('old', '2026-11-01T10:00:00.000Z')], hasMore: false, scope };
        };
        const page = <ChannelsDirectoryClient tenantSlug="acme" />;
        const { rerender } = render(<App>{page}</App>);
        type('ръжда');
        fireEvent.click(await screen.findByRole('radio', { name: 'All channels' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Show older' }));
        await screen.findByText('текст old');
        expect(new URLSearchParams(window.location.search).get('q')).toBe('ръжда');

        rerender(<App><p>the post</p></App>);
        rerender(<App>{page}</App>);
        expect(box()).toHaveValue('ръжда');
        expect(screen.getByRole('radio', { name: 'All channels' })).toBeChecked();
        expect(screen.getByText('текст old')).toBeInTheDocument();
        await settle();

        // Read again on the way back: a post taken down since is not kept.
        gone = true;
        rerender(<App><p>the post</p></App>);
        rerender(<App>{page}</App>);
        await waitFor(() => expect(screen.queryByText('текст old')).toBeNull());

        type('');
        await waitFor(() => expect(window.location.search).toBe(''));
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
