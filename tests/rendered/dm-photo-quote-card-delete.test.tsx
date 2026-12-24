/**
 * What a direct message carries, on the web (#3857): the photo, the quoted
 * message, the link card, «Изтрий» on one's own message, and a declined
 * conversation opened by its address.
 *
 * The timeline and the bubble are the REAL ones and the words come from the
 * Bulgarian catalogue, so a missing key fails here rather than on a phone.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as React from 'react';

import { TooltipProvider } from '@/components/ui/tooltip';

import bg from '../../messages/bg/app.json';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () => {
    const catalogue = jest.requireActual('../../messages/bg/app.json');
    return {
        useTranslations: (ns: string) => (key: string, vars: Record<string, string> = {}) => {
            const value = `${ns}.${key}`.split('.').reduce<unknown>(
                (node, part) => (node as Record<string, unknown> | undefined)?.[part], catalogue);
            if (typeof value !== 'string') throw new Error(`no Bulgarian text for ${ns}.${key}`);
            return value.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars[name]));
        },
        useLocale: () => 'bg',
    };
});

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/exchange/threads',
    useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantSlug: 'acme' }),
}));

const apiPost = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: jest.fn(),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
}));

const triggerUndo = jest.fn();
const toastError = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => (...a: unknown[]) => triggerUndo(...a),
    useToast: () => ({ error: (...a: unknown[]) => toastError(...a) }),
}));

const plainSwr = jest.fn();
jest.mock('swr', () => ({ __esModule: true, default: (...a: unknown[]) => plainSwr(...a) }));

import { DmConversationClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/dm/[conversationId]/DmConversationClient';
import { DM_PHOTO_MAX_BYTES } from '@/lib/image/dm-photo-limits';
import { ApiClientError } from '@/lib/api-client';
import { buildCspHeader } from '@/lib/security/csp';

const chat = bg.chat as Record<string, string>;
const ME = 'user-me';
const THEM = 'user-them';

function message(over: Record<string, unknown> = {}) {
    return {
        id: 'm1', senderUserId: THEM, body: 'Имате ли още пшеница?',
        createdAt: '2026-12-20T09:00:00.000Z', editedAt: null, deletedAt: null, reactions: [],
        attachment: null, linkCard: null, replyTo: null, ...over,
    };
}

const PHOTO = { mime: 'image/jpeg', bytes: 1000, sha256: 'x' };

function mount(messages: unknown[], over: Record<string, unknown> = {}) {
    const mutate = jest.fn();
    // A FRESH object per call, as a poll parses new JSON.
    const answer = (list: unknown[]) => plainSwr.mockImplementation((key: string | null) => ({
        data: key === '/api/social/blocks' || key === null ? { blocks: [] } : {
            id: 'c1', state: 'ACCEPTED', initiatedByUserId: THEM,
            counterparty: { userId: THEM, displayName: 'Иван Петров', farmName: 'Примерна ферма' },
            lastMessageAt: null, lastReadAt: '2026-12-21T00:00:00.000Z',
            olderCursor: null, hasOlder: false, ...over, messages: list,
        },
        error: undefined, isLoading: false, mutate,
    }));
    const tree = () => (
        <TooltipProvider delayDuration={0}>
            <DmConversationClient conversationId="c1" myUserId={ME} personBlocksEnabled={false} />
        </TooltipProvider>
    );
    answer(messages);
    const view = render(tree());
    return { mutate, poll: (list: unknown[]) => { answer(list); view.rerender(tree()); } };
}

function row(id: string): HTMLElement {
    const el = document.querySelector<HTMLElement>(`[data-row-key="${id}"]`);
    if (!el) throw new Error(`no row ${id}`);
    return el;
}

beforeEach(() => {
    setViewport('mobile');
    jest.clearAllMocks();
    apiPost.mockResolvedValue({});
});
afterEach(restoreViewport);

describe('a photo', () => {
    it('is shown through the message\'s own route, named, in a box of fixed size', () => {
        mount([message({ body: null, attachment: PHOTO })]);
        const img = within(row('m1')).getByRole('img', { name: 'Снимка' });
        expect(img).toHaveAttribute('src', '/api/social/messages/m1/photo');
        // The box is there before the bytes, so nothing moves when they land.
        // As tall as a portrait photo was before the box was fixed: a 4:3 box
        // shows a photographed document at half the size.
        for (const cls of ['h-80', 'w-80', 'object-contain']) {
            expect(img).toHaveClass(cls);
        }
        expect(img.className).not.toMatch(/h-auto|aspect-/);
    });

    it('that cannot be loaded says so instead of leaving a broken picture', () => {
        mount([message({ body: null, attachment: PHOTO })]);
        fireEvent.error(within(row('m1')).getByRole('img'));
        expect(within(row('m1')).queryByRole('img')).toBeNull();
        expect(within(row('m1')).getByText('Снимката не можа да бъде заредена.')).toBeInTheDocument();
    });

    it('is not asked for once the message is deleted, and a text message has none', () => {
        mount([
            message({ id: 'gone', body: null, deletedAt: '2026-12-20T10:00:00.000Z' }),
            message({ id: 'text' }),
        ]);
        expect(screen.queryByRole('img')).toBeNull();
        expect(within(row('gone')).getByText(chat.messageDeleted)).toBeInTheDocument();
    });
});

describe('the quoted message', () => {
    const quote = (over: Record<string, unknown>) => message({
        id: 'm2', body: '480 €/т',
        replyTo: { id: 'q', senderUserId: ME, body: 'Колко искате?', deleted: false, ...over },
    });

    it('is shown on the message, with who wrote it', () => {
        mount([quote({}), message({
            id: 'm3', senderUserId: ME, body: 'добре',
            replyTo: { id: 'm2', senderUserId: THEM, body: '480 €/т', deleted: false },
        })]);
        const mine = within(row('m2')).getByRole('group', { name: chat.replyingTo });
        expect(mine).toHaveTextContent('Вие: Колко искате?');
        expect(within(row('m3')).getByRole('group', { name: chat.replyingTo }))
            .toHaveTextContent('Иван Петров: 480 €/т');
    });

    it('that was deleted says so; a quoted photo says «Снимка»', () => {
        mount([
            { ...quote({ body: null, deleted: true }), id: 'a' },
            { ...quote({ body: null }), id: 'b' },
        ]);
        expect(within(row('a')).getByRole('group')).toHaveTextContent(chat.messageDeleted);
        expect(within(row('b')).getByRole('group')).toHaveTextContent('Вие: Снимка');
    });

    it('answering a photo quotes «Снимка» in the composer, never nothing', () => {
        mount([message({ body: null, attachment: PHOTO })]);
        fireEvent.click(within(row('m1')).getByRole('button', { name: chat.replyToMessage }));
        expect(screen.getByText(chat.replyingTo).parentElement).toHaveTextContent('Снимка');
    });
});

describe('the link card', () => {
    const card = (over: Record<string, unknown> = {}) => message({
        body: 'виж това',
        linkCard: {
            url: 'https://www.example.bg/a?b=1', title: 'Цени на пшеницата',
            description: 'Седмичен преглед', fetchedAt: null, ...over,
        },
    });

    it('shows title, description and host, and opens the page safely', () => {
        mount([card()]);
        const link = within(row('m1')).getByRole('link');
        expect(link).toHaveTextContent('Цени на пшеницата');
        expect(link).toHaveTextContent('Седмичен преглед');
        expect(link).toHaveTextContent('www.example.bg');
        expect(link).toHaveAttribute('href', 'https://www.example.bg/a?b=1');
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
        // Nothing is fetched from the other site.
        expect(within(row('m1')).queryByRole('img')).toBeNull();
    });

    it('with no title is still a link, by its host; an address that is not https is none', () => {
        mount([
            { ...card({ title: null, description: null }), id: 'bare' },
            { ...card({ url: 'javascript:alert(1)' }), id: 'bad' },
        ]);
        expect(within(row('bare')).getByRole('link')).toHaveTextContent('www.example.bg');
        expect(within(row('bad')).queryByRole('link')).toBeNull();
    });
});

describe('«Изтрий» on my own message', () => {
    const mine = message({ id: 'mine', senderUserId: ME, body: 'моето' });
    const press = () => fireEvent.click(screen.getByRole('button', { name: 'Изтрий' }));
    const undo = (n = 0) => triggerUndo.mock.calls[n][0];

    for (const viewport of ['mobile', 'desktop'] as const) {
        it(`${viewport}: is offered on my live message only`, () => {
            setViewport(viewport);
            mount([message(), mine, message({ id: 'gone', senderUserId: ME, deletedAt: '2026-12-20T10:00:00.000Z' })]);
            const buttons = screen.getAllByRole('button', { name: 'Изтрий' });
            expect(buttons).toHaveLength(1);
            expect(row('mine')).toContainElement(buttons[0]);
            // Touch has no hover, so the control must be visible there.
            expect(buttons[0].className).toContain('pointer-coarse:opacity-100');
        });
    }

    it('sends nothing until the window passes, and a poll meanwhile changes neither the message nor «Отмени»', async () => {
        const answer = message({ id: 'm9', replyTo: { id: 'mine', senderUserId: ME, body: 'моето', deleted: false } });
        const { mutate, poll } = mount([mine, answer]);
        press();
        expect(screen.queryByText(/моето/)).toBeNull();
        expect(within(row('mine')).getByText(chat.messageDeleted)).toBeInTheDocument();
        // The answer that quotes it does not go on showing the words.
        expect(within(row('m9')).getByRole('group')).toHaveTextContent(chat.messageDeleted);

        poll([{ ...mine }, { ...answer }]);
        expect(screen.queryByText(/моето/)).toBeNull();
        expect(apiDelete).not.toHaveBeenCalled();
        act(() => { undo().undoAction(); });
        expect(within(row('mine')).getByText('моето')).toBeInTheDocument();

        press();
        await undo(1).action();
        expect(apiDelete).toHaveBeenCalledWith('/api/social/messages/mine');
        act(() => { undo(1).onCommit(); });
        expect(mutate).toHaveBeenCalled();
        expect(screen.queryByText(/моето/)).toBeNull();
    });

    it('that fails brings the message back, says so, and asks the server again', () => {
        const { mutate } = mount([mine]);
        press();
        act(() => { undo().onError(new Error('boom')); });
        expect(screen.getByText('моето')).toBeInTheDocument();
        expect(toastError).toHaveBeenCalledWith('Съобщението не можа да бъде изтрито. Опитайте отново.');
        expect(mutate).toHaveBeenCalled();
    });

    it('stops quoting it in the composer', () => {
        mount([mine]);
        fireEvent.click(screen.getByRole('button', { name: chat.replyToMessage }));
        expect(screen.getByText(chat.replyingTo)).toBeInTheDocument();
        press();
        expect(screen.queryByText(chat.replyingTo)).toBeNull();
    });

    it('of a message already gone is not a failure', () => {
        mount([mine]);
        press();
        act(() => { undo().onError(new ApiClientError('Not found.', 'MESSAGE_NOT_FOUND', 404)); });
        expect(screen.queryByText('моето')).toBeNull();
        expect(toastError).not.toHaveBeenCalled();
    });
});

describe('a declined conversation opened by its address', () => {
    it('says so and offers nowhere to write', () => {
        mount([message()], { state: 'DECLINED' });
        expect(screen.getByText('Разговорът е отказан. Не можете да си пишете в него.')).toBeInTheDocument();
        expect(screen.getByText('Имате ли още пшеница?')).toBeInTheDocument();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(screen.queryByRole('button', { name: chat.send })).toBeNull();
        expect(screen.queryByRole('button', { name: chat.replyToMessage })).toBeNull();
    });
});

describe('sending a photo', () => {
    const fetchMock = jest.fn();
    const realFetch = global.fetch;
    const jpeg = (size = 10) => new File([new Uint8Array(size)], 'niva.jpg', { type: 'image/jpeg' });
    const pick = async (file: File) => {
        fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
        // The button comes back once the file has been read, or refused.
        await waitFor(() => expect(screen.getByRole('button', { name: 'Добави снимка' })).toBeEnabled());
    };

    beforeEach(() => {
        global.fetch = fetchMock as unknown as typeof fetch;
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    });
    afterEach(() => { global.fetch = realFetch; });

    it('shows it first, then sends it with the caption to the photo route', async () => {
        const { mutate } = mount([message()]);
        expect(screen.getByRole('button', { name: 'Добави снимка' })).toBeInTheDocument();
        await pick(jpeg());
        const src = screen.getByRole('img', { name: 'Снимка' }).getAttribute('src')!;
        // The app's own policy must let the browser show it: `blob:` is refused.
        const allowed = /img-src ([^;]+)/.exec(buildCspHeader('n'))![1].split(' ');
        expect(allowed).toContain(new URL(src).protocol);

        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ето я' } });
        fireEvent.click(screen.getByRole('button', { name: chat.send }));
        await waitFor(() => expect(mutate).toHaveBeenCalled());
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/social/conversations/c1/photos');
        expect(init.method).toBe('POST');
        expect((init.body as FormData).get('photo')).toBeInstanceOf(File);
        expect((init.body as FormData).get('body')).toBe('ето я');
        expect((init.body as FormData).get('tenantSlug')).toBe('acme');
        await waitFor(() => expect(screen.queryByRole('img')).toBeNull());
        expect(screen.getByRole('textbox')).toHaveValue('');
        expect(apiPost).not.toHaveBeenCalledWith(expect.stringMatching(/messages$/), expect.anything());
    });

    it('needs no words, says it is being sent, and goes only once', async () => {
        let finish: (v: unknown) => void = () => undefined;
        fetchMock.mockReturnValue(new Promise((r) => { finish = r; }));
        mount([message()]);
        await pick(jpeg());
        const button = screen.getByRole('button', { name: chat.send });
        fireEvent.click(button);
        expect(await screen.findByRole('status')).toHaveTextContent('Изпраща се…');
        expect(button).toBeDisabled();
        fireEvent.click(button);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await act(async () => { finish({ ok: true, json: async () => ({}) }); });
        expect(screen.queryByRole('status')).toBeNull();
    });

    it('can be taken off again', async () => {
        mount([message()]);
        await pick(jpeg());
        fireEvent.click(screen.getByRole('button', { name: 'Махни снимката' }));
        expect(screen.queryByRole('img')).toBeNull();
        expect(screen.getByRole('button', { name: chat.send })).toBeDisabled();
    });

    it('refuses the wrong type and too large a file before sending', async () => {
        mount([message()]);
        await pick(new File(['x'], 'a.pdf', { type: 'application/pdf' }));
        expect(screen.getByRole('alert')).toHaveTextContent('Изберете снимка във формат JPEG, PNG или WebP.');
        await pick(jpeg(DM_PHOTO_MAX_BYTES + 1));
        expect(screen.getByRole('alert')).toHaveTextContent('Снимката е твърде голяма. Изберете снимка до 4 MB.');
        expect(screen.queryByRole('img')).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('that cannot be read says so', async () => {
        const read = jest.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
            this.dispatchEvent(new ProgressEvent('error'));
        });
        mount([message()]);
        await pick(jpeg());
        read.mockRestore();
        expect(screen.getByRole('alert')).toHaveTextContent(chat.photoLoadFailed);
        expect(screen.queryByRole('img')).toBeNull();
    });

    it('that was refused is no longer spoken of once a text message is sent', async () => {
        mount([message()]);
        await pick(new File(['x'], 'a.heic', { type: 'image/heic' }));
        expect(screen.getByRole('alert')).toBeInTheDocument();
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'без снимка' } });
        fireEvent.click(screen.getByRole('button', { name: chat.send }));
        await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('takes the server\'s refusal with it when it is removed', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });
        mount([message()]);
        await pick(jpeg());
        fireEvent.click(screen.getByRole('button', { name: chat.send }));
        expect(await screen.findByText(chat.photoTooMany)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Махни снимката' }));
        expect(screen.queryByText(chat.photoTooMany)).toBeNull();
    });

    it('that the server refuses keeps the photo and the words, and gives the reason', async () => {
        fetchMock.mockResolvedValue({
            ok: false, status: 413,
            json: async () => ({ error: { code: 'CHAT_MEDIA_QUOTA_EXCEEDED', message: 'Мястото Ви е запълнено.' } }),
        });
        mount([message()]);
        await pick(jpeg());
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'ето я' } });
        fireEvent.click(screen.getByRole('button', { name: chat.send }));
        expect(await screen.findByText('Мястото Ви е запълнено.')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Снимка' })).toBeInTheDocument();
        expect(screen.getByRole('textbox')).toHaveValue('ето я');
    });

    it('too often, or on a failing server, is said in the reader\'s language', async () => {
        const answer = (status: number) => ({
            ok: false, status, json: async () => ({ error: { code: 'X', message: 'English prose.' } }),
        });
        fetchMock.mockResolvedValueOnce(answer(429)).mockResolvedValueOnce(answer(500));
        mount([message()]);
        await pick(jpeg());
        fireEvent.click(screen.getByRole('button', { name: chat.send }));
        expect(await screen.findByText(chat.photoTooMany)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: chat.send }));
        expect(await screen.findByText(chat.sendFailed)).toBeInTheDocument();
    });

    it('and answering a message replace each other: the route carries no quote', async () => {
        mount([message()]);
        const reply = () => fireEvent.click(screen.getByRole('button', { name: chat.replyToMessage }));
        reply();
        await pick(jpeg());
        expect(screen.queryByText(chat.replyingTo)).toBeNull();
        reply();
        expect(screen.queryByRole('img')).toBeNull();
        expect(screen.getByText(chat.replyingTo)).toBeInTheDocument();
    });

    it('is not offered until the conversation is accepted', () => {
        mount([message({ senderUserId: ME })], { state: 'REQUEST', initiatedByUserId: ME });
        expect(screen.queryByRole('button', { name: 'Добави снимка' })).toBeNull();
    });
});
