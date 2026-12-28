/**
 * Rendered: naming people in a channel (#3858). The «@» button on the feed,
 * answering a person by name on the post page, and that who is TOLD is read
 * from the text at the moment of sending.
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
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: (...a: unknown[]) => (String(a[0]).endsWith('/read') ? Promise.resolve({}) : apiPost(...a)),
}));

import { mentionedIn } from '@/app/t/[tenantSlug]/(app)/channels/channel-mentions';
import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { PostPermalinkClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/posts/[postId]/PostPermalinkClient';
import { TooltipProvider } from '@/components/ui/tooltip';

import { restoreViewport, setViewport } from './viewport';

const post = (id: string, authorUserId: string, over: object = {}) => ({
    id, authorUserId, author: { displayName: null, farmName: null, farmHandle: null }, body: `текст ${id}`,
    kind: 'POST', createdAt: new Date(Date.UTC(2026, 11, 20, 9, Number(id.slice(1)))).toISOString(),
    deleted: false, resolvedAt: null, replyCount: 0, card: null, attachment: null, ...over,
});
const named = (displayName: string | null, farmName: string | null = null) =>
    ({ author: { displayName, farmName, farmHandle: null } });

let joined = true;
let replies: ReturnType<typeof post>[] = [];
const people = jest.fn();

beforeEach(() => {
    setViewport('desktop');
    joined = true;
    replies = [];
    people.mockReset().mockResolvedValue({ people: [{ userId: 'u-mariya', displayName: 'Мария Тестова' }] });
    apiPost.mockReset().mockResolvedValue({ postId: 'sent' });
    apiGet.mockReset().mockImplementation(async (url: string) => {
        const { pathname } = new URL(url, 'https://x.test');
        if (pathname.endsWith('/mentionable')) return people(url);
        if (pathname === '/api/social/profile') return { displayName: 'Аз', published: true };
        if (pathname === '/api/social/channels') {
            return { channels: [{ id: 'c1', key: 'crop:wheat', nameBg: 'П', nameEn: 'W', joined, banned: false }] };
        }
        if (pathname === '/api/social/channels/c1') return { posts: [], hasMore: false };
        if (pathname.endsWith('/replies')) return { replies, hasMore: false };
        return {
            post: post('p1', 'u-asker', { ...named('Петър Примерен'), replyCount: replies.length }),
            channelId: 'c1', parentPostId: null,
        };
    });
});
afterEach(restoreViewport);

const mount = async (node: React.ReactNode) => {
    render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
            <TooltipProvider>{node}</TooltipProvider>
        </SWRConfig>,
    );
    await act(async () => undefined);
};
const feed = () => mount(<ChannelFeedClient tenantSlug="acme" channelId="c1" myUserId="me" />);
const thread = () => mount(<PostPermalinkClient tenantSlug="acme" channelId="c1" postId="p1" myUserId="me" />);
const box = (name: RegExp) => screen.getByRole('textbox', { name }) as HTMLTextAreaElement;
const sendIt = async () => {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^(Send|Post)$/ })));
};
const row = (text: string) => screen.getByText(text).closest<HTMLElement>('[data-row-key]')!;

describe('who is told', () => {
    const ivan = { userId: 'u1', name: 'Иван' };
    const petrov = { userId: 'u2', name: 'Иван Петров' };
    it.each([
        ['both, while both stand in the text', 'здр @Иван и @Иван Петров', ['u2', 'u1']],
        ['the longer name alone, when only it is left', 'здр @Иван Петров', ['u2']],
        ['the shorter alone', 'здр @Иван, кажи', ['u1']],
        ['nobody once the name is deleted', 'здр Иван Петров', []],
    ])('%s', (_what, body, ids) => {
        expect(mentionedIn(body, [ivan, petrov])).toEqual(ids);
    });

    it('two people of one name need the name twice', () => {
        const twins = [{ userId: 'a', name: 'Иван' }, { userId: 'b', name: 'Иван' }];
        expect(mentionedIn('@Иван', twins)).toHaveLength(1);
        expect(mentionedIn('@Иван и @Иван', twins)).toEqual(['a', 'b']);
    });

    it('a name that is only the start of another word names nobody', () => {
        expect(mentionedIn('здр @Иванка', [ivan])).toEqual([]);
        expect(mentionedIn('здр @Иванка и @Иван!', [ivan])).toEqual(['u1']);
    });
});

describe('the «@» button', () => {
    const search = async (text: string) => {
        fireEvent.click(screen.getByRole('combobox', { name: 'Mention someone' }));
        fireEvent.change(await screen.findByPlaceholderText('Search by name…'), { target: { value: text } });
    };

    it('writes the name where the caret is, and tells that person', async () => {
        await feed();
        const text = box(/Write in the channel|channel/i);
        fireEvent.change(text, { target: { value: 'здравей утре' } });
        text.setSelectionRange(7, 7);
        await search('Мар');
        fireEvent.click(await screen.findByText('Мария Тестова'));
        expect(text.value).toBe('здравей @Мария Тестова утре');
        await sendIt();
        expect(apiPost).toHaveBeenCalledTimes(1);
        expect(apiPost.mock.calls[0][1]).toMatchObject({ mentionUserIds: ['u-mariya'] });
    });

    it.each(['desktop', 'mobile'] as const)('gives the focus back to the text (%s)', async (device) => {
        setViewport(device);
        await feed();
        await search('Мар');
        fireEvent.click(await screen.findByText('Мария Тестова'));
        await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
        expect(document.activeElement).toBe(document.querySelector('textarea'));
    });

    it('sends no ids once the name is deleted from the text', async () => {
        await feed();
        await search('Мар');
        fireEvent.click(await screen.findByText('Мария Тестова'));
        fireEvent.change(box(/channel/i), { target: { value: 'размислих' } });
        await sendIt();
        expect(apiPost.mock.calls[0][1]).not.toHaveProperty('mentionUserIds');
    });

    it('asks for two letters before it asks the server, and says who can be found', async () => {
        await feed();
        await search('М');
        await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
        expect(screen.getByText(/at least two letters/)).toBeInTheDocument();
        expect(people).not.toHaveBeenCalled();
    });

    it('says a failed search failed, not that nobody is there', async () => {
        people.mockRejectedValue(new Error('down'));
        await feed();
        await search('Мар');
        expect(await screen.findByText('The search failed. Try again.')).toBeInTheDocument();
    });

    it('is not there for somebody who may not post', async () => {
        joined = false;
        await feed();
        expect(screen.queryByRole('combobox', { name: 'Mention someone' })).toBeNull();
    });
});

describe('answering a person by name', () => {
    const reply = (text: string) => within(row(text)).queryByRole('button', { name: 'Reply to this person' });

    it('names the author of an ANSWER, who would hear nothing otherwise', async () => {
        replies = [
            post('r2', 'u-elena', named('Елена Примерна')),
            post('r3', 'u-farm', named(null, 'ЗК Тест')),
        ];
        await thread();
        fireEvent.click(reply('текст r2')!);
        fireEvent.click(reply('текст r3')!);
        expect(box(/reply/i).value).toBe('@Елена Примерна @ЗК Тест ');
        await sendIt();
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        const [url, body] = apiPost.mock.calls[0];
        expect(url).toMatch(/channel-posts\/p1\/replies$/);
        expect([...body.mentionUserIds].sort()).toEqual(['u-elena', 'u-farm']);
    });

    it('tells the second of two people with one name, once the first is deleted', async () => {
        // Two workers of one farm, neither with a name of their own.
        replies = [post('r2', 'u-first', named(null, 'ЗК Тест')), post('r3', 'u-second', named(null, 'ЗК Тест'))];
        await thread();
        fireEvent.click(reply('текст r2')!);
        fireEvent.change(box(/reply/i), { target: { value: '' } });
        fireEvent.click(reply('текст r3')!);
        await sendIt();
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(apiPost.mock.calls[0][1].mentionUserIds).toEqual(['u-second']);
    });

    it('is offered only where there is a name, and not on my own words', async () => {
        replies = [
            post('r2', 'me', named('Аз')),
            post('r3', 'u-x', { author: null }),
            post('r4', 'u-y', named('Живко Тестов')),
        ];
        await thread();
        expect(reply('текст r2')).toBeNull();
        expect(reply('текст r3')).toBeNull();
        expect(reply('текст r4')).not.toBeNull();
    });

    it('is not offered to somebody who may not post', async () => {
        joined = false;
        replies = [post('r4', 'u-y', named('Живко Тестов'))];
        await thread();
        expect(reply('текст r4')).toBeNull();
    });

    it('stops at five people, and says so', async () => {
        replies = [2, 3, 4, 5, 6, 7].map((n) => post(`r${n}`, `u${n}`, named(`Човек${n}`)));
        await thread();
        for (const n of [2, 3, 4, 5, 6, 7]) fireEvent.click(reply(`текст r${n}`)!);
        expect(screen.getByRole('alert')).toHaveTextContent('at most five');
        expect(box(/reply/i).value).not.toContain('Човек7');
        await sendIt();
        expect(apiPost.mock.calls[0][1].mentionUserIds).toHaveLength(5);
    });
});
