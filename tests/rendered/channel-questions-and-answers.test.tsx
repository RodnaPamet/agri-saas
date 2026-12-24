/**
 * Rendered: questions, answers and «Решено» in the channels (#3857).
 *
 * The REAL timeline, the real SWR and a small double of the server that keeps
 * state, because the rules here run through a refresh: the first answer turns
 * the thread read on, and a long thread is read on to the answer just sent.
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
const apiPost = jest.fn();
const apiPut = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiPut: (...a: unknown[]) => apiPut(...a),
}));

import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { PostPermalinkClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/posts/[postId]/PostPermalinkClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';

import { restoreViewport, setViewport } from './viewport';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 9, minute)).toISOString();
const post = (over: object = {}) => ({
    id: 'q1', authorUserId: 'me', author: { displayName: 'Иван', farmName: null, farmHandle: null },
    body: 'Кога се сее?', kind: 'QUESTION', createdAt: at(0), deleted: false,
    resolvedAt: null as string | null, replyCount: 0, card: null, attachment: null, ...over,
});
type Post = ReturnType<typeof post>;
const answer = (n: number, over: object = {}) =>
    post({ id: `a${n}`, authorUserId: 'other', body: `отговор ${n}`, kind: 'POST', createdAt: at(n), ...over });

const PAGE = 50;
const FEED = '/api/social/channels/c1';
let server: {
    channels: { id: string; joined: boolean; banned: boolean }[];
    post: Post;
    parentPostId: string | null;
    replies: Post[];
    parentHidden: boolean;
    feed: Post[];
};
const channel = (over: object = {}) => ({
    id: 'c1', key: 'crop:wheat', nameBg: 'Пшеница', nameEn: 'Wheat', kind: 'CROP',
    memberCount: 3, slowModeSeconds: 0, joined: true, banned: false, ...over,
});

beforeEach(() => {
    jest.clearAllMocks();
    server = {
        channels: [channel()], post: post(), parentPostId: null, replies: [], parentHidden: false, feed: [],
    };
    apiGet.mockReset().mockImplementation(async (url: string) => {
        const { pathname, searchParams } = new URL(url, 'https://x.test');
        if (pathname === '/api/social/profile') return { displayName: 'Иван', published: true };
        if (pathname === '/api/social/channels') return { channels: server.channels };
        if (pathname === FEED) return { posts: server.feed, hasMore: false };
        if (pathname.endsWith('/replies')) {
            if (server.parentHidden) return { replies: [], hasMore: false, parentHidden: true };
            const from = server.replies.findIndex((r) => r.id === searchParams.get('afterId')) + 1;
            return {
                replies: server.replies.slice(from, from + PAGE),
                hasMore: server.replies.length > from + PAGE,
            };
        }
        return {
            post: { ...server.post, replyCount: server.replies.length },
            channelId: 'c1', parentPostId: server.parentPostId,
        };
    });
    apiPost.mockReset().mockImplementation(async (url: string, body: { body?: string }) => {
        if (url.endsWith('/join')) {
            server.channels = [channel()];
            return {};
        }
        const sent = answer(server.replies.length + 1, { id: 'sent', authorUserId: 'me', body: body.body });
        if (url.endsWith('/replies')) server.replies.push(sent);
        return { postId: 'sent' };
    });
    apiPut.mockReset().mockImplementation(async (_url: string, body: { resolved: boolean }) => {
        server.post = { ...server.post, resolvedAt: body.resolved ? at(30) : null };
        return { resolvedAt: server.post.resolvedAt };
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
const thread = () => mount(<PostPermalinkClient tenantSlug="acme" channelId="c1" postId="q1" myUserId="me" />);

const row = (text: string) => screen.getByText(text).closest<HTMLElement>('[data-row-key]')!;
const replyBox = () => screen.queryByPlaceholderText('Your reply') as HTMLTextAreaElement | null;
const send = () => screen.getByRole('button', { name: /^(Send|Post)$/ });
const type = (box: HTMLElement, text: string) => fireEvent.change(box, { target: { value: text } });
const repliesSent = () => apiPost.mock.calls.filter(([url]) => String(url).endsWith('/replies'));
const refusal = (code: string, message: string, status = 403) => new ApiClientError(message, code, status);

describe.each(['mobile', 'desktop'] as const)('the feed (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('marks a question, and links to its answers', async () => {
        server.feed = [
            post({ id: 'open', body: 'отворен', replyCount: 3 }),
            post({ id: 'done', body: 'приключен', resolvedAt: at(5), replyCount: 1 }),
            post({ id: 'plain', body: 'обикновена', kind: 'POST' }),
            post({ id: 'gone', body: '', deleted: true, author: null, replyCount: 2 }),
            post({ id: 'gone-alone', body: '', deleted: true, author: null }),
        ];
        await feed();
        expect(within(row('отворен')).getByText('Question')).toBeInTheDocument();
        expect(within(row('отворен')).getByRole('link', { name: '3 replies' }))
            .toHaveAttribute('href', '/t/acme/channels/c1/posts/open');
        expect(within(row('приключен')).getByText('Solved')).toBeInTheDocument();
        expect(within(row('приключен')).queryByText('Question')).toBeNull();
        expect(within(row('приключен')).getByRole('link', { name: '1 reply' })).toBeInTheDocument();
        // No answers yet: the same place, to give the first one.
        expect(within(row('обикновена')).queryByText('Question')).toBeNull();
        expect(within(row('обикновена')).getByRole('link', { name: 'Reply' }))
            .toHaveAttribute('href', '/t/acme/channels/c1/posts/plain');
        // A deleted post keeps the answers other people gave, and nothing else.
        expect(screen.getByRole('link', { name: '2 replies' })).toBeInTheDocument();
        expect(screen.getAllByText('Question')).toHaveLength(1);
        expect(screen.getAllByRole('link', { name: 'Reply' })).toHaveLength(1);
    });
});

describe('the feed', () => {
    it('invites nobody to answer who may not', async () => {
        server.channels = [channel({ joined: false })];
        server.feed = [post({ body: 'без отговор' }), post({ id: 'q2', body: 'с отговор', replyCount: 1 })];
        await feed();
        expect(screen.queryByRole('link', { name: 'Reply' })).toBeNull();
        expect(screen.getByRole('link', { name: '1 reply' })).toBeInTheDocument();
    });

    it('posts a question when it is ticked, once, and a plain post after it', async () => {
        await feed();
        const box = screen.getByPlaceholderText(/Write to the channel/i);
        const tick = screen.getByRole('checkbox', { name: 'This is a question' });
        fireEvent.click(tick);
        type(box, 'въпрос');
        fireEvent.click(send());
        await waitFor(() => expect(box).toHaveValue(''));
        expect(apiPost.mock.calls[0].slice(0, 2)).toEqual([
            '/api/social/channels/c1/posts', { body: 'въпрос', tenantSlug: 'acme', kind: 'QUESTION' },
        ]);
        expect(tick).not.toBeChecked();
        type(box, 'дума');
        fireEvent.click(send());
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
        expect(apiPost.mock.calls[1][1]).toEqual({ body: 'дума', tenantSlug: 'acme' });
    });

    it('keeps the words when a later refresh of the feed fails', async () => {
        await feed();
        const box = screen.getByPlaceholderText(/Write to the channel/i);
        type(box, 'важно');
        apiGet.mockRejectedValue(new ApiClientError('x', 'OFFLINE', 0));
        await act(async () => {
            window.dispatchEvent(new Event('focus'));
        });
        await waitFor(() => expect(apiGet.mock.calls.filter(([u]) => u === FEED).length).toBeGreaterThan(1));
        expect(screen.getByPlaceholderText(/Write to the channel/i)).toHaveValue('важно');
    });
});

describe.each([
    ['the feed', feed, /Write to the channel/i],
    ['the post page', thread, 'Your reply'],
] as const)('a send that is refused, on %s', (_name, open, placeholder) => {
    it.each([
        ['slow mode', refusal('CHANNEL_SLOW_MODE', 'Каналът е в бавен режим.', 400), 'Каналът е в бавен режим.'],
        ['a ban', refusal('CHANNEL_BANNED', 'Вече не можете да публикувате в този канал.'), 'Вече не можете да публикувате в този канал.'],
        ['too many mentions', refusal('CHANNEL_TOO_MANY_MENTIONS', 'Най-много пет души.', 400), 'Най-много пет души.'],
        ['too many requests', refusal('RATE_LIMITED', 'Too many requests. Retry after 9 seconds.', 429), 'Too many requests. Try again in a little while.'],
        ['no connection', new ApiClientError('x', 'OFFLINE', 0), /No internet connection/],
        ['a broken server', new ApiClientError('boom', 'INTERNAL', 500), 'Could not send. Please try again.'],
    ])('%s: says why and keeps the text', async (_case, err, sentence) => {
        await open();
        apiPost.mockRejectedValue(err);
        const box = screen.getByPlaceholderText(placeholder);
        type(box, 'важно');
        fireEvent.click(send());
        expect(await screen.findByRole('alert')).toHaveTextContent(sentence);
        expect(box).toHaveValue('важно');
        // The same words sent again carry the same key, so a lost answer to the
        // first try cannot become a second post.
        fireEvent.click(send());
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
        const [first, second] = apiPost.mock.calls.map((c) => c[3].headers['Idempotency-Key']);
        expect(first).toBeTruthy();
        expect(second).toBe(first);
    });

    it('two taps in one frame send once', async () => {
        await open();
        type(screen.getByPlaceholderText(placeholder), 'веднъж');
        const button = send();
        // One act: React has not re-rendered between the two, as on a phone.
        await act(async () => {
            button.click();
            button.click();
        });
        expect(apiPost).toHaveBeenCalledTimes(1);
    });
});

describe('answering on the post page', () => {
    it.each(['mobile', 'desktop'] as const)('%s: the first answer appears by itself', async (viewport) => {
        setViewport(viewport);
        await thread();
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Question');
        expect(screen.getByText('No replies yet')).toBeInTheDocument();
        type(replyBox()!, 'през октомври');
        fireEvent.click(send());
        expect(await screen.findByText('през октомври', { selector: '[data-row-key] *' })).toBeInTheDocument();
        expect(repliesSent()[0].slice(0, 2)).toEqual([
            '/api/social/channel-posts/q1/replies',
            { body: 'през октомври', tenantSlug: 'acme', alsoToChannel: false },
        ]);
        await waitFor(() => expect(replyBox()).toHaveValue(''));
        expect(screen.queryByText('No replies yet')).toBeNull();
        // The controls on answers are untouched.
        expect(within(row('през октомври')).getByRole('button', { name: /Delete/ })).toBeInTheDocument();
    });

    it('goes to the channel too only for the answer it was ticked for', async () => {
        await thread();
        const tick = screen.getByRole('checkbox', { name: 'Also send to the channel' });
        fireEvent.click(tick);
        type(replyBox()!, 'за всички');
        fireEvent.click(send());
        await waitFor(() => expect(replyBox()).toHaveValue(''));
        expect(repliesSent()[0][1]).toMatchObject({ alsoToChannel: true });
        expect(tick).not.toBeChecked();
    });

    it('an answer that was sent is not reported as failed when the refresh fails', async () => {
        await thread();
        type(replyBox()!, 'изпратен');
        apiGet.mockRejectedValue(new ApiClientError('x', 'OFFLINE', 0));
        fireEvent.click(send());
        await waitFor(() => expect(replyBox()).toHaveValue(''));
        expect(screen.queryByText(/No internet connection/)).toBeNull();
    });

    it('reads a long thread on to the answer just sent', async () => {
        server.replies = Array.from({ length: 120 }, (_, i) => answer(i + 1));
        await thread();
        expect(screen.getByText('отговор 50')).toBeInTheDocument();
        expect(screen.queryByText('отговор 51')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'More replies' }));
        expect(await screen.findByText('отговор 100')).toBeInTheDocument();
        expect(screen.queryByText('отговор 101')).toBeNull();
        type(replyBox()!, 'последен');
        fireEvent.click(send());
        expect(await screen.findByText('последен', { selector: '[data-row-key] *' })).toBeInTheDocument();
        expect(screen.getAllByText('отговор 100')).toHaveLength(1);
        expect(screen.getByText('отговор 120')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'More replies' })).toBeNull();
    });

    it('somebody who is not a member joins here, and then may answer', async () => {
        server.channels = [channel({ joined: false })];
        await thread();
        expect(replyBox()).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Join' }));
        await waitFor(() => expect(replyBox()).not.toBeNull());
        expect(apiPost).toHaveBeenCalledWith('/api/social/channels/c1/join', {});
    });

    it.each<[string, () => void, RegExp | null]>([
        ['a banned member', () => { server.channels = [channel({ banned: true })]; }, /cannot|no longer|can't/i],
        ['a closed channel', () => { server.channels = []; }, /That channel is closed\./],
        ['a deleted post', () => { server.post = post({ deleted: true, body: '', author: null }); }, null],
        // The post was read before it was hidden; the thread read says so.
        ['a post hidden meanwhile', () => {
            server.replies = [answer(1)];
            server.parentHidden = true;
        }, /This post was removed, and the replies to it are not shown\./],
        ['an answer’s own page', () => { server.parentPostId = 'root'; }, null],
    ])('no composer for %s', async (_case, arrange, sentence) => {
        arrange();
        await thread();
        // Control: the page is there.
        expect(screen.getByRole('link', { name: /Open the channel/i })).toBeInTheDocument();
        expect(replyBox()).toBeNull();
        expect(screen.queryByRole('checkbox')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();
        if (sentence) expect(screen.getByText(sentence)).toBeInTheDocument();
    });
});

describe('«Решено»', () => {
    it('the person who asked marks it, and undoes that', async () => {
        await thread();
        expect(within(row('Кога се сее?')).getByText('Question')).toBeInTheDocument();
        const button = screen.getByRole('button', { name: 'Mark as solved' });
        await act(async () => {
            button.click();
            button.click();
        });
        expect(await screen.findByText('Solved')).toBeInTheDocument();
        expect(apiPut.mock.calls).toEqual([['/api/social/channel-posts/q1/resolved', { resolved: true }]]);
        fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
        await waitFor(() => expect(screen.queryByText('Solved')).toBeNull());
        expect(apiPut).toHaveBeenLastCalledWith('/api/social/channel-posts/q1/resolved', { resolved: false });
    });

    it('a refusal is said, and the badge stays as it was', async () => {
        apiPut.mockRejectedValue(refusal('CHANNEL_NOT_THE_ASKER', 'Само питалият може.'));
        await thread();
        fireEvent.click(screen.getByRole('button', { name: 'Mark as solved' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Само питалият може.');
        expect(screen.queryByText('Solved')).toBeNull();
    });

    it.each([
        ['somebody else’s question', { authorUserId: 'other' }],
        ['a plain post', { kind: 'POST' }],
        ['a deleted question', { deleted: true, body: '', author: null }],
    ])('not on %s', async (_case, over) => {
        server.post = post(over);
        await thread();
        expect(screen.getByRole('link', { name: /Open the channel/i })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Mark as solved' })).toBeNull();
    });
});
