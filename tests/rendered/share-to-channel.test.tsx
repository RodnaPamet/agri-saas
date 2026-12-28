/**
 * A share as a channel post (#3685): the REAL share page and the feed's REAL
 * send, over a double of the server.
 *
 * A channel is read by everybody in the product. So what is pinned is that
 * nothing leaves before a question that names the channel is answered, that
 * only a channel this person may write in is offered, and that a refusal
 * keeps what was written.
 */
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

const push = jest.fn();
const router = { push, replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() };
jest.mock('next/navigation', () => ({
    useRouter: () => router,
    usePathname: () => '/t/acme/share',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme Farms', tenantSlug: 'acme' }),
}));
jest.mock('@/components/ai/ai-consent', () => ({
    useAiConsentGate: () => ({ ensure: async () => true, dialog: null }),
}));
jest.mock('@/app/t/[tenantSlug]/(app)/share/DiaryDestination', () => ({ DiaryDestination: () => null }));
jest.mock('@/lib/pwa/share-stash', () => ({
    readShared: jest.fn(),
    discardShared: jest.fn().mockResolvedValue(undefined),
}));

import { ShareClient } from '@/app/t/[tenantSlug]/(app)/share/ShareClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { discardShared, readShared } from '@/lib/pwa/share-stash';

import { restoreViewport, setViewport } from './viewport';

const discard = discardShared as jest.Mock;
const PHOTO = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'leaf.jpg', { type: 'image/jpeg' });
const LINK = 'Новина\nhttps://example.test/a';
const channel = (id: string, nameEn: string, over: object = {}) => ({
    id, nameEn, nameBg: `${nameEn} (бг)`, joined: true, banned: false, ...over,
});

let directory: () => Response;
let answer: () => Response | Promise<Response>;
let posts: { url: string; key: string; body: Record<string, unknown> }[];
const json = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;

const realFetch = global.fetch;
beforeEach(() => {
    jest.clearAllMocks();
    posts = [];
    directory = () => json({
        channels: [
            channel('c1', 'Wheat'),
            channel('c2', 'Sunflower', { joined: false }),
            channel('c3', 'Barley', { banned: true }),
        ],
    });
    answer = () => json({ postId: 'p1' }, 201);
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') return url === '/api/social/channels?tenantSlug=acme' ? directory() : json({}, 404);
        posts.push({
            url,
            key: new Headers(init!.headers).get('Idempotency-Key')!,
            body: init!.body instanceof FormData
                ? Object.fromEntries(init!.body.entries())
                : JSON.parse(String(init!.body)),
        });
        return answer();
    }) as unknown as typeof fetch;
});
afterEach(() => {
    restoreViewport();
    global.fetch = realFetch;
});

async function mount(
    share: { file?: File | null; text?: string },
    props: Partial<React.ComponentProps<typeof ShareClient>> = {},
) {
    (readShared as jest.Mock).mockResolvedValue({ file: null, text: '', sharedAt: Date.now(), ...share });
    render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
            <TooltipProvider>
                <ShareClient tenantSlug="acme" photoHint={null} diary={false} channels arrival={null} {...props} />
            </TooltipProvider>
        </SWRConfig>,
    );
    await act(async () => {});
}
const click = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const openForm = async () => {
    await waitFor(() => expect(screen.getByRole('button', { name: 'Channel post' })).toBeInTheDocument());
    await click('Channel post');
};
const pickWheat = async () => {
    await act(async () => { fireEvent.click(screen.getByRole('combobox', { name: /Channel/ })); });
    await act(async () => { fireEvent.click(await screen.findByRole('option', { name: 'Wheat' })); });
};
const words = () => screen.getByRole('textbox', { name: /Text/ }) as HTMLTextAreaElement;
const confirm = async () => {
    const dialog = await screen.findByRole('dialog', { name: /Post to the channel “Wheat”/ });
    expect(dialog).toHaveTextContent(/Everybody in Agrent.*farm's name.*your own name/);
    expect(posts).toEqual([]);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Post' })); });
};

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('a link becomes a post only after the channel is named and confirmed', async () => {
        await mount({ text: LINK });
        expect(screen.getByRole('heading', { name: 'Shared text' })).toBeInTheDocument();
        await openForm();
        expect(words()).toHaveValue(LINK);
        expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled(); // no channel yet
        await pickWheat();
        await click('Post');
        await confirm();

        await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/channels/c1'));
        expect(posts).toEqual([{
            url: '/api/social/channels/c1/posts', key: expect.any(String), body: { body: LINK, tenantSlug: 'acme' },
        }]);
        expect(discard).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled();
    });
});

it('a second press while the question is still closing is not a second post', async () => {
    // jsdom runs no animations, so it takes the question away at once. A browser
    // keeps it, pressable, until the closing animation ends: named here by state.
    const real = window.getComputedStyle.bind(window);
    const styles = jest.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const style = real(el, pseudo);
        Object.defineProperty(style, 'animationName', {
            configurable: true, get: () => el.getAttribute('data-state') ?? 'none',
        });
        return style;
    });
    try {
        setViewport('desktop');
        await mount({ text: LINK });
        await openForm();
        await pickWheat();
        await click('Post');
        const dialog = await screen.findByRole('dialog', { name: /Wheat/ });
        const post = within(dialog).getByRole('button', { name: 'Post' });
        await act(async () => { fireEvent.click(post); });
        await waitFor(() => expect(push).toHaveBeenCalled());
        expect(post).toBeInTheDocument(); // or the press below proves nothing
        await act(async () => { fireEvent.click(post); });
        expect(posts).toHaveLength(1);
    } finally {
        styles.mockRestore();
    }
});

it('answering «Cancel» sends nothing and keeps the share', async () => {
    await mount({ text: LINK });
    await openForm();
    await pickWheat();
    await click('Post');
    const dialog = await screen.findByRole('dialog', { name: /Wheat/ });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' })); });
    expect(posts).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
    expect(words()).toHaveValue(LINK);
});

it('a photo with words goes to the scanned media route, words and all', async () => {
    await mount({ file: PHOTO, text: 'Ръжда?' });
    await openForm();
    await screen.findByRole('button', { name: 'Remove photo' });
    await pickWheat();
    await click('Post');
    await confirm();
    await waitFor(() => expect(posts).toEqual([{
        url: '/api/social/channels/c1/media', key: expect.any(String),
        body: { photo: expect.any(File), body: 'Ръжда?', tenantSlug: 'acme' },
    }]));
});

it('a refusal says why, keeps words, photo and share, and a retry is the same post', async () => {
    answer = () => json({ error: { code: 'CHANNEL_SLOW_MODE', message: 'Изчакайте 20 секунди.' } }, 403);
    await mount({ file: PHOTO, text: 'виж' });
    await openForm();
    await screen.findByRole('button', { name: 'Remove photo' });
    await pickWheat();
    await click('Post');
    await confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent('Изчакайте 20 секунди.');
    expect(words()).toHaveValue('виж');
    expect(discard).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();

    answer = () => json({ postId: 'p1' }, 201);
    await click('Post');
    const dialog = await screen.findByRole('dialog', { name: /Wheat/ });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Post' })); });
    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(posts[1].key).toBe(posts[0].key);
});

it('a photo too large for a channel is not dropped quietly: the person says to go without it', async () => {
    const big = new File([new Uint8Array(5 * 1024 * 1024)], 'big.png', { type: 'image/png' });
    await mount({ file: big, text: 'виж' });
    await openForm();
    await pickWheat();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled();
    await click('Continue without the photo');
    expect(screen.getByRole('button', { name: 'Post' })).toBeEnabled();
});

it('a channel lost while the question is open is not posted to, and the words stay', async () => {
    await mount({ text: LINK });
    await openForm();
    await pickWheat();
    await click('Post');
    await screen.findByRole('dialog', { name: /Wheat/ });
    directory = () => json({ channels: [] });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(words()).toHaveValue(LINK);
    expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
    expect(posts).toEqual([]);
});

it('somebody who left while it was sending is not pulled back, and the share is used up', async () => {
    let release!: (r: Response) => void;
    answer = () => new Promise<Response>((r) => { release = r; });
    await mount({ text: LINK });
    await openForm();
    await pickWheat();
    await click('Post');
    await confirm();
    cleanup();
    await act(async () => { release(json({ postId: 'p1' }, 201)); });
    await waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
    expect(push).not.toHaveBeenCalled();
});

it('offers only a channel the person is in and not banned from', async () => {
    await mount({ text: LINK });
    await openForm();
    await act(async () => { fireEvent.click(screen.getByRole('combobox', { name: /Channel/ })); });
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Wheat']);
});

it('a photo is not offered to a channel by somebody who is in none', async () => {
    directory = () => json({ channels: [channel('c2', 'Sunflower', { joined: false })] });
    await mount({ file: PHOTO, text: 'x' }, { diary: true });
    expect(screen.getByRole('button', { name: 'New diary entry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Channel post' })).toBeNull();
    expect(screen.queryByText('x')).toBeNull();
});

it('a photo that only a channel could take leads to the channels', async () => {
    directory = () => json({ channels: [] });
    await mount({ file: PHOTO });
    expect(await screen.findByText(/there is no channel you can post in right now/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'To the channels' })).toBeInTheDocument();
});

it('text with no channel to go to says so, and leads to the channels', async () => {
    directory = () => json({ channels: [] });
    await mount({ text: LINK }, { diary: true, photoHint: { available: true } });
    expect(await screen.findByText(/there is no channel you can post in right now/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /New diary entry|AI suggestion|Channel post/ })).toBeNull();
    await click('To the channels');
    expect(push).toHaveBeenCalledWith('/t/acme/channels');
    expect(discard).not.toHaveBeenCalled();
});

it('text while channels are off: says why, and does not ask for them', async () => {
    await mount({ text: LINK }, { channels: false });
    expect(screen.getByText(/channels are not switched on for you/)).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
});

it('channels that could not be read are not «you are in none», and can be asked again', async () => {
    const good = directory;
    directory = () => json({}, 500);
    await mount({ text: LINK });
    expect(await screen.findByText('The channels could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByText(/there is no channel you can post in right now/)).toBeNull();
    directory = good;
    await click(/again|retry/i);
    expect(await screen.findByRole('button', { name: 'Channel post' })).toBeInTheDocument();
});

it('a text too long for a post is said, not cut', async () => {
    await mount({ text: 'я'.repeat(4001) });
    await openForm();
    await pickWheat();
    expect(screen.getByText(/too long/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled();
    fireEvent.change(words(), { target: { value: 'я'.repeat(4000) } });
    expect(screen.getByRole('button', { name: 'Post' })).toBeEnabled();
});

it('an older worker that stashed no text: says how to get the new one', async () => {
    (readShared as jest.Mock).mockResolvedValue(null);
    render(<ShareClient tenantSlug="acme" photoHint={null} diary channels={false} arrival="empty" />);
    expect(await screen.findByText(/accept the new version/)).toBeInTheDocument();
});
