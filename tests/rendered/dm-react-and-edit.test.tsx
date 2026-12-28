/**
 * Reactions and editing in a direct message on the web (#3859), over real SWR,
 * so what is shown after a change is what the cache really holds.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';
import { SWRConfig } from 'swr';

import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';

import { installInView } from './in-view';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () => {
    const catalogue = jest.requireActual('../../messages/bg/app.json');
    const common = jest.requireActual('../../messages/bg/shared.json');
    return {
        useTranslations: (ns?: string) => (key: string, vars: Record<string, string> = {}) => {
            const path = (ns ? `${ns}.${key}` : key).split('.');
            const read = (root: unknown) => path.reduce<unknown>(
                (node, part) => (node as Record<string, unknown> | undefined)?.[part], root);
            const value = read(catalogue) ?? read(common);
            if (typeof value !== 'string') throw new Error(`no Bulgarian text for ${path.join('.')}`);
            return value.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name]));
        },
        useLocale: () => 'bg',
    };
});
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn() }),
    usePathname: () => '/t/acme/exchange/threads',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantSlug: 'acme' }),
}));
const api = { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() };
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => api.get(...a),
    apiPost: (...a: unknown[]) => api.post(...a),
    apiPatch: (...a: unknown[]) => api.patch(...a),
    apiDelete: (...a: unknown[]) => api.delete(...a),
}));
const toastError = jest.fn();
const toast = { error: (...a: unknown[]) => toastError(...a) };
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => jest.fn(),
    useToast: () => toast,
}));

import { DmConversationClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/dm/[conversationId]/DmConversationClient';

const ME = 'user-me';
const THEM = 'user-them';
const CONVERSATION = '/api/social/conversations/c1';

type Wire = {
    id: string; senderUserId: string; body: string | null; createdAt: string; editedAt: string | null;
    deletedAt: string | null; reactions: { userId: string; emoji: string }[]; replyTo: unknown;
};
const msg = (id: string, senderUserId: string, over: Partial<Wire> = {}): Wire => ({
    id, senderUserId, body: `текст ${id}`, createdAt: '2026-12-20T09:00:00.000Z', editedAt: null,
    deletedAt: null, reactions: [], replyTo: null, ...over,
});

/** What the server holds; a change reaches the screen only through a re-read or a patch. */
let server: Record<string, unknown> & { messages: Wire[] };
let olderPage: Wire[];

async function mount(messages: Wire[], over: Record<string, unknown> = {}) {
    server = {
        id: 'c1', state: 'ACCEPTED', initiatedByUserId: THEM, counterparty: null, lastMessageAt: null,
        lastReadAt: '2026-12-21T00:00:00.000Z', olderCursor: null, hasOlder: false, messages, ...over,
    };
    render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
            <TooltipProvider delayDuration={0}>
                <DmConversationClient conversationId="c1" myUserId={ME} personBlocksEnabled />
            </TooltipProvider>
        </SWRConfig>,
    );
    await waitFor(() => expect(row(messages[0].id)).not.toBeNull());
    await act(async () => undefined);
}
let blocks: { blockedUserId: string }[];
const row = (id: string) => document.querySelector<HTMLElement>(`[data-row-key="${id}"]`)!;
const control = (id: string, name: string) => within(row(id)).queryByRole('button', { name });
const react = async (id: string, name: string) => {
    fireEvent.click(control(id, 'Реакция')!);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name })); });
};

beforeEach(() => {
    setViewport('desktop');
    installInView();
    jest.resetAllMocks();
    blocks = [];
    olderPage = [];
    api.get.mockImplementation(async (url: string) => {
        if (url.startsWith(`${CONVERSATION}?before=`)) return { ...server, messages: olderPage, olderCursor: null, hasOlder: false };
        if (url === CONVERSATION) return JSON.parse(JSON.stringify(server));
        return { blocks };
    });
    for (const verb of [api.post, api.patch, api.delete]) verb.mockResolvedValue(undefined);
});
afterEach(restoreViewport);

describe('reacting', () => {
    it('puts the chosen reaction on that message at once, before the server answers', async () => {
        await mount([msg('a', THEM), msg('b', THEM)]);
        api.post.mockReturnValue(new Promise(() => undefined));
        await react('a', 'Харесвам');
        expect(api.post).toHaveBeenCalledWith('/api/social/messages/a/reactions', { emoji: '👍' });
        expect(await within(row('a')).findByText('👍')).toBeInTheDocument();
        expect(within(row('b')).queryByText('👍')).toBeNull();
    });

    it('takes back one already given, and leaves the other person\'s', async () => {
        await mount([msg('a', THEM, { reactions: [{ userId: ME, emoji: '👍' }, { userId: THEM, emoji: '👍' }] })]);
        expect(within(row('a')).getByText('👍 2')).toBeInTheDocument();
        api.delete.mockReturnValue(new Promise(() => undefined));
        fireEvent.click(control('a', 'Реакция')!);
        const given = await screen.findByRole('button', { name: 'Харесвам' });
        expect(given).toHaveAttribute('aria-pressed', 'true');
        await act(async () => { fireEvent.click(given); });
        const [url, init] = api.delete.mock.calls[0];
        expect(url).toBe('/api/social/messages/a/reactions');
        expect(JSON.parse(init.body)).toEqual({ emoji: '👍' });
        expect(api.post).not.toHaveBeenCalledWith(url, expect.anything());
        expect(await within(row('a')).findByText('👍')).toBeInTheDocument();
    });

    it('can remove a reaction of mine that is not among the six', async () => {
        await mount([msg('a', THEM, { reactions: [{ userId: ME, emoji: '🌾' }] })]);
        await react('a', '🌾');
        expect(api.delete).toHaveBeenCalledTimes(1);
    });

    it('puts it back and says so when the server refuses', async () => {
        await mount([msg('a', THEM)]);
        api.post.mockRejectedValue(new Error('offline'));
        await react('a', 'Сърце');
        await waitFor(() => expect(toastError).toHaveBeenCalledWith('Реакцията не беше запазена. Опитайте отново.'));
        expect(within(row('a')).queryByText('❤️')).toBeNull();
    });
});

describe('editing', () => {
    const open = async (id: string) => {
        fireEvent.click(control(id, 'Редактирай')!);
        return screen.findByLabelText<HTMLTextAreaElement>(/Текст на съобщението/);
    };
    const save = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Запази' })); });

    it('is offered on my own words only', async () => {
        await mount([
            msg('mine', ME), msg('theirs', THEM), msg('photo', ME, { body: null }),
            msg('gone', ME, { body: null, deletedAt: '2026-12-20T10:00:00.000Z' }),
        ]);
        expect(control('mine', 'Редактирай')).toBeInTheDocument();
        for (const id of ['theirs', 'photo', 'gone']) expect(control(id, 'Редактирай')).toBeNull();
    });

    it('saves the new words and shows them marked as edited', async () => {
        await mount([msg('a', ME), msg('b', THEM)]);
        const field = await open('a');
        expect(field.value).toBe('текст a');
        expect(screen.getByRole('button', { name: 'Запази' })).toBeDisabled();
        fireEvent.change(field, { target: { value: ' поправено ' } });
        api.patch.mockImplementation(async () => {
            server.messages[0] = { ...server.messages[0], body: 'поправено', editedAt: '2026-12-20T11:00:00.000Z' };
        });
        await save();
        expect(api.patch).toHaveBeenCalledWith('/api/social/messages/a', { body: 'поправено' });
        expect(await within(row('a')).findByText('поправено')).toBeInTheDocument();
        expect(within(row('a')).getByText('редактирано')).toBeInTheDocument();
        expect(within(row('b')).queryByText('редактирано')).toBeNull();
        expect(screen.queryByLabelText(/Текст на съобщението/)).toBeNull();
    });

    it('changes a message on an older page and the quotes of it, which no poll brings again', async () => {
        olderPage = [msg('old', ME)];
        await mount(
            [msg('a', THEM, { replyTo: { id: 'old', senderUserId: ME, body: 'текст old', deleted: false } })],
            { hasOlder: true, olderCursor: 'cur' },
        );
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'По-стари съобщения' })); });
        fireEvent.change(await open('old'), { target: { value: 'ново' } });
        api.patch.mockImplementation(async () => {
            server.messages[0].replyTo = { id: 'old', senderUserId: ME, body: 'ново', deleted: false };
        });
        await save();
        expect(await within(row('old')).findByText('ново')).toBeInTheDocument();
        expect(within(row('old')).getByText('редактирано')).toBeInTheDocument();
        expect(within(row('a')).getByRole('group')).toHaveTextContent('ново');
    });

    it('keeps the words and says why when they were not saved', async () => {
        await mount([msg('a', ME)]);
        const field = await open('a');
        fireEvent.change(field, { target: { value: 'поправено' } });
        api.patch.mockRejectedValueOnce(new Error('offline'));
        await save();
        expect(await screen.findByText('Промяната не беше запазена. Опитайте отново.')).toBeInTheDocument();
        expect(field.value).toBe('поправено');
        api.patch.mockRejectedValueOnce(new ApiClientError('Тази заявка още не е приета.', 'DM_REQUEST_NOT_ACCEPTED', 403));
        await save();
        expect(await screen.findByText('Тази заявка още не е приета.')).toBeInTheDocument();
    });
});

describe('with no signal', () => {
    it('keeps the conversation and the words being typed on the screen', async () => {
        await mount([msg('a', THEM)]);
        const composer = screen.getByRole<HTMLTextAreaElement>('textbox');
        fireEvent.change(composer, { target: { value: 'недописано' } });
        api.get.mockRejectedValue(new Error('offline'));
        api.post.mockRejectedValue(new Error('offline'));
        await react('a', 'Сърце');
        await waitFor(() => expect(toastError).toHaveBeenCalled());
        await act(async () => undefined);
        expect(row('a')).toBeInTheDocument();
        expect(composer.value).toBe('недописано');
        expect(composer).toBeInTheDocument();
    });

    it('but takes it away when the server says it is not theirs to read', async () => {
        await mount([msg('a', THEM)]);
        api.get.mockRejectedValue(new ApiClientError('няма', 'CONVERSATION_NOT_FOUND', 404));
        await react('a', 'Сърце');
        await waitFor(() => expect(row('a')).toBeNull());
    });
});

it('says so when an answer to a request was not saved', async () => {
    await mount([msg('a', THEM)], { state: 'REQUEST' });
    api.post.mockRejectedValue(new Error('offline'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Отказвам' })); });
    expect(toastError).toHaveBeenCalledWith('Отговорът не беше записан. Опитайте отново.');
});

it('offers neither in a request nobody has accepted', async () => {
    await mount([msg('a', ME)], { state: 'REQUEST', initiatedByUserId: ME });
    expect(control('a', 'Реакция')).toBeNull();
    expect(control('a', 'Редактирай')).toBeNull();
});

it('offers neither once I have blocked the other person', async () => {
    blocks = [{ blockedUserId: THEM }];
    await mount([msg('a', ME), msg('b', THEM)]);
    await waitFor(() => expect(control('a', 'Реакция')).toBeNull());
    expect(control('a', 'Редактирай')).toBeNull();
});
