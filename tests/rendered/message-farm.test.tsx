/**
 * Rendered: «Пиши» to a farm (#3861) — the public page's link, the page it
 * opens, the button, and a channel post.
 */
import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';

const push = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn() }),
    usePathname: () => '/',
    useSearchParams: () => new URLSearchParams(),
    notFound: () => {
        throw new Error('NOT_FOUND');
    },
    redirect: (to: string) => {
        throw new Error(`REDIRECT ${to}`);
    },
}));
jest.mock('next-intl/server', () => ({
    // The project-wide `next-intl` mock, over the same English catalogue.
    getTranslations: async (ns: string) => jest.requireMock('next-intl').useTranslations(ns),
}));

const auth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => auth() }));
const flags = new Set<string>();
const flagAsked = jest.fn();
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: async (key: string, userId: string | null) => {
        flagAsked(key, userId);
        return flags.has(key);
    },
}));
const findMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { tenantMembership: { findMany: (a: unknown) => findMany(a) } },
}));
const readPublicFarmProfile = jest.fn();
jest.mock('@/app-layer/usecases/public-farm-profile', () => ({
    readPublicFarmProfile: (h: string) => readPublicFarmProfile(h),
}));
const ownFarmHandles = jest.fn();
jest.mock('@/app-layer/usecases/direct-messages', () => ({ ownFarmHandles: (u: string) => ownFarmHandles(u) }));
jest.mock('@/lib/auth/entra-gate', () => ({ farmsHeldByEntraGate: async () => new Set(['held']) }));
jest.mock('@/lib/auth/suspension-page', () => ({ redirectIfSuspended: async () => undefined }));

const apiPost = jest.fn();
const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiGet: (...a: unknown[]) => apiGet(...a),
}));

import { PostPermalinkClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/posts/[postId]/PostPermalinkClient';
import PublicFarmProfilePage from '@/app/f/[handle]/page';
import MessageFarmPage from '@/app/social/message/[handle]/page';
import { MessageFarmButton } from '@/components/messaging/MessageFarmButton';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';
import { restoreViewport, setViewport } from './viewport';

const PROFILE = {
    handle: 'pobeda', displayName: 'Стопанство Победа', tagline: null, about: null,
    oblast: null, crops: [], logoUrl: null, photoUrls: [], indexable: false,
};
const member = (slug: string, tenantId = slug) => ({
    tenantId, role: 'OWNER', entraGateDeniedAt: null, tenant: { slug, name: `Farm ${slug}` },
});
const wrap = (node: React.ReactNode) => render(<TooltipProvider>{node}</TooltipProvider>);
const landing = async () => wrap(await MessageFarmPage({ params: Promise.resolve({ handle: 'pobeda' }) }));

beforeEach(() => {
    jest.clearAllMocks();
    [auth, findMany, readPublicFarmProfile, ownFarmHandles, apiPost, apiGet].forEach((m) => m.mockReset());
    flags.clear();
    flags.add('social.public-profile').add('social.direct-messages');
    auth.mockResolvedValue({ user: { id: 'me' } });
    findMany.mockResolvedValue([member('acme')]);
    readPublicFarmProfile.mockResolvedValue(PROFILE);
    ownFarmHandles.mockResolvedValue([]);
});

afterEach(restoreViewport);

describe('the public page /f/{handle}', () => {
    const html = async () =>
        renderToStaticMarkup(await PublicFarmProfilePage({ params: Promise.resolve({ handle: 'pobeda' }) }));

    it('links into the app, without asking who is looking', async () => {
        expect(await html()).toContain('href="/social/message/pobeda"');
        expect(auth).not.toHaveBeenCalled();
        // Asked about nobody, so the page cannot differ between visitors.
        expect(flagAsked.mock.calls.map(([, user]) => user)).toEqual([null, null]);
    });

    it('has no link while direct messages are off', async () => {
        flags.delete('social.direct-messages');
        expect(await html()).not.toContain('/social/message');
    });
});

describe('the page it opens', () => {
    it('sends somebody signed out through sign-in and back here', async () => {
        auth.mockResolvedValue(null);
        await expect(landing()).rejects.toThrow('REDIRECT /login?next=%2Fsocial%2Fmessage%2Fpobeda');
    });

    it('is not there while direct messages are off', async () => {
        flags.delete('social.direct-messages');
        await expect(landing()).rejects.toThrow('NOT_FOUND');
    });

    it('opens nothing by itself, and one farm is not asked about', async () => {
        await landing();
        expect(screen.getByRole('heading')).toHaveTextContent('Write to Стопанство Победа');
        expect(screen.queryByRole('radio')).toBeNull();
        expect(apiPost).not.toHaveBeenCalled();
        // A machine operator is kept off the social surfaces.
        expect(findMany.mock.calls[0][0].where.role).toEqual({ not: 'MECHANISATOR' });
    });

    it('writes from the farm that is chosen, and not from one that is held', async () => {
        findMany.mockResolvedValue([member('acme'), member('gated', 'held'), member('other')]);
        apiPost.mockResolvedValue({ conversationId: 'c1', state: 'REQUEST' });
        await landing();
        expect(screen.getAllByRole('radio')).toHaveLength(2);
        fireEvent.click(screen.getByRole('radio', { name: 'Farm other' }));
        fireEvent.click(screen.getByRole('button', { name: 'Write' }));
        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/other/exchange/threads/dm/c1'));
        expect(apiPost).toHaveBeenCalledWith('/api/social/conversations', { handle: 'pobeda', tenantSlug: 'other' });
    });

    it('one of your own farms: says so, with no button', async () => {
        ownFarmHandles.mockResolvedValue(['pobeda']);
        await landing();
        expect(screen.getByText(/This is your own farm/)).toBeInTheDocument();
        expect(screen.queryByRole('button')).toBeNull();
    });

    it('a farm that is not published gets the sentence a blocked reader gets', async () => {
        readPublicFarmProfile.mockResolvedValue(null);
        await landing();
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('The conversation could not be opened.');
        expect(screen.queryByRole('button')).toBeNull();
        // The installed app has no browser bar, and this page has no menu.
        expect(screen.getByRole('link', { name: 'Back to Agrent' })).toHaveAttribute('href', '/tenants');
    });
});

describe('the button', () => {
    const press = () => {
        wrap(<MessageFarmButton handle="pobeda" tenantSlug="acme" />);
        fireEvent.click(screen.getByRole('button'));
    };

    it.each([
        // Blocked, unknown and ownerless are one answer on the server and here.
        ['not found or blocked', new ApiClientError('That conversation was not found.', 'CONVERSATION_NOT_FOUND', 404), 'The conversation could not be opened.'],
        ['the hourly limit', new ApiClientError('x', 'RATE_LIMITED', 429, undefined, undefined, 1801), /Try again in 31 min\./],
        ['a limit with no time', new ApiClientError('x', 'RATE_LIMITED', 429), /Try again later\./],
        ['no connection', new ApiClientError('x', 'OFFLINE', 0), /No internet connection/],
        ['a slow server', new ApiClientError('The server took too long to respond.', 'TIMEOUT', 0), 'The conversation could not be opened.'],
        ['a broken server', new ApiClientError('boom', 'INTERNAL', 500), 'The conversation could not be opened.'],
        ['a refusal with its own sentence', new ApiClientError('Проверете стопанството си.', 'FARM_NOT_VERIFIED', 403), 'Проверете стопанството си.'],
    ])('%s', async (_name, error, sentence) => {
        apiPost.mockRejectedValue(error);
        press();
        expect(await screen.findByRole('alert')).toHaveTextContent(sentence);
        expect(push).not.toHaveBeenCalled();
        // Usable again.
        expect(screen.getByRole('button')).toBeEnabled();
    });

    // A 201 with nowhere to go: every send in a declined conversation is a
    // not-found, whichever side declined it.
    it('a declined conversation is the same answer, and is not opened', async () => {
        apiPost.mockResolvedValue({ conversationId: 'c1', state: 'DECLINED' });
        press();
        expect(await screen.findByRole('alert')).toHaveTextContent('The conversation could not be opened.');
        expect(push).not.toHaveBeenCalled();
        expect(screen.getByRole('button')).toBeEnabled();
    });

    it('two taps are one conversation', async () => {
        apiPost.mockResolvedValue({ conversationId: 'c1', state: 'REQUEST' });
        wrap(<MessageFarmButton handle="pobeda" tenantSlug="acme" />);
        const button = screen.getByRole('button');
        // In one batch, before the button has had a chance to turn busy.
        act(() => {
            button.click();
            button.click();
        });
        await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
        expect(apiPost).toHaveBeenCalledTimes(1);
    });
});

describe.each([['mobile'], ['desktop']] as const)('a channel post, on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    const post = {
        id: 'p1', authorUserId: 'them', body: 'Продавам пшеница', kind: 'POST',
        createdAt: '2026-12-20T08:00:00.000Z', deleted: false, resolvedAt: null, replyCount: 0,
        author: { displayName: 'Иван', farmName: 'Победа', farmHandle: 'pobeda' as string | null } as object | null,
    };
    const open = async (over: Partial<typeof post> = {}, props: object = {}) => {
        apiGet.mockImplementation(async (url: string) =>
            url === '/api/social/channels?tenantSlug=acme'
                ? { channels: [] }
                : { post: { ...post, ...over }, channelId: 'c', parentPostId: null },
        );
        render(
            <SWRConfig value={{ provider: () => new Map() }}>
                <TooltipProvider>
                    <PostPermalinkClient
                        tenantSlug="acme" channelId="c" postId="p1" myUserId="me" directMessagesEnabled {...props}
                    />
                </TooltipProvider>
            </SWRConfig>,
        );
        await screen.findByText(/Open the channel|channel/i, { selector: 'a.underline' });
        return screen.queryByRole('button', { name: /^Write to/ });
    };

    it('offers «Пиши» to the farm it was written as', async () => {
        const button = await open();
        expect(button).toHaveTextContent('Write to Победа');
        apiPost.mockResolvedValue({ conversationId: 'c9', state: 'ACCEPTED' });
        fireEvent.click(button!);
        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/exchange/threads/dm/c9'));
    });

    it.each<[string, Partial<typeof post>, object]>([
        ['my own post', { authorUserId: 'me' }, {}],
        ['a post from my own farm', {}, { myFarmHandles: ['pobeda'] }],
        ['a farm with no public page', { author: { displayName: 'Иван', farmName: 'Победа', farmHandle: null } }, {}],
        ['a hidden post', { deleted: true, body: '', author: null }, {}],
        ['direct messages off', {}, { directMessagesEnabled: false }],
    ])('not on %s', async (_name, over, props) => {
        expect(await open(over, props)).toBeNull();
    });
});
