/**
 * «Чака сигнал» on the website (#4079): a direct message written with no
 * connection stays in the conversation and goes by itself, once.
 *
 * The queue, the api client and the timeline are the REAL ones; only the
 * network is a stand-in, one that remembers messages by their key as the
 * server does. The words come from the Bulgarian catalogue.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import * as React from 'react';

import { TooltipProvider } from '@/components/ui/tooltip';

import bg from '../../messages/bg/app.json';
import { installInView } from './in-view';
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
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantContext: () => ({ tenantSlug: 'acme' }),
}));

const triggerUndo = jest.fn();
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => (...a: unknown[]) => triggerUndo(...a),
    useToast: () => ({ error: jest.fn() }),
}));

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: undefined, error: undefined, isLoading: false, mutate: jest.fn() }),
}));

const plainSwr = jest.fn();
jest.mock('swr', () => ({ __esModule: true, default: (...a: unknown[]) => plainSwr(...a) }));

const signOut = jest.fn();
jest.mock('next-auth/react', () => ({ signOut: (...a: unknown[]) => signOut(...a) }));
jest.mock('@/lib/pwa/web-push-device', () => ({ unsubscribeWebPush: async () => undefined }));

import { DmConversationClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/dm/[conversationId]/DmConversationClient';
import { ThreadsClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/ThreadsClient';
import { ApiClientError } from '@/lib/api-client';
import { purgeDeviceCaches, signOutAndPurge } from '@/lib/auth/sign-out';
import { dropWaitingMessages, waitingMessages } from '@/lib/messaging/waiting-messages';

const chat = bg.chat as Record<string, string>;
const ME = 'user-me';
const THEM = 'user-them';

// ─── The network ───

type Answer = 'ok' | 'stored, answer lost' | { status: number; code?: string; message?: string };
interface Posted { conversation: string; body: string; idempotencyKey: string; linkUrl?: string; replyToMessageId?: string }

const net = {
    online: true,
    signedInAs: ME as string | null,
    /** The answers to the next sends; 'ok' when there are none. */
    answers: [] as Answer[],
    posts: [] as Posted[],
    /** Key → id: what the server has. */
    stored: new Map<string, Posted & { id: string }>(),
    /** Resolves the send that is held in the air. */
    release: null as null | (() => void),
    holdNext: false,
};

const json = (status: number, body: unknown) => ({
    ok: status < 400,
    status,
    headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
});

async function network(url: string, init?: { method?: string; body?: string }) {
    if (!net.online) throw new TypeError('Failed to fetch');
    if (url === '/api/offline/whoami') {
        return net.signedInAs ? json(200, { userId: net.signedInAs }) : json(401, {});
    }
    const to = /conversations\/([^/]+)\/messages$/.exec(url);
    if (!to || init?.method !== 'POST') return json(200, {});
    const posted = { ...(JSON.parse(init.body!) as Posted), conversation: to[1]! };
    net.posts.push(posted);
    if (net.holdNext) {
        net.holdNext = false;
        await new Promise<void>((resolve) => { net.release = resolve; });
    }
    const answer = net.answers.shift() ?? 'ok';
    if (typeof answer === 'object') {
        return json(answer.status, { error: { code: answer.code, message: answer.message } });
    }
    const had = net.stored.get(posted.idempotencyKey);
    const id = had?.id ?? `server-${net.stored.size + 1}`;
    net.stored.set(posted.idempotencyKey, { ...posted, id });
    if (answer === 'stored, answer lost') throw Object.assign(new Error('late'), { name: 'TimeoutError' });
    return json(had ? 200 : 201, { messageId: id, deduplicated: Boolean(had) });
}

function setOnline(on: boolean) {
    net.online = on;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => on });
    window.dispatchEvent(new Event(on ? 'online' : 'offline'));
}

// ─── The screen ───

const wire = (over: Record<string, unknown>) => ({
    id: 'm1', senderUserId: THEM, body: 'Имате ли още пшеница?',
    createdAt: '2026-12-20T09:00:00.000Z', editedAt: null, deletedAt: null, reactions: [],
    attachment: null, linkCard: null, replyTo: null, ...over,
});

let conversation: Record<string, unknown> = {};
let loadError: unknown;
const mutate = jest.fn();

function open(id = 'c1') {
    const tree = () => (
        <TooltipProvider delayDuration={0}>
            <DmConversationClient conversationId={id} myUserId={ME} personBlocksEnabled={false} />
        </TooltipProvider>
    );
    const view = render(tree());
    return { ...view, poll: () => view.rerender(tree()) };
}

const wait = (ms = 0) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

async function write(text: string) {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: chat.send }));
    await wait();
}

const box = () => screen.getByRole<HTMLTextAreaElement>('textbox').value;
const rowOf = (text: string) => screen.getByText(text).closest<HTMLElement>('[data-row-key]')!;
const bodies = () => net.posts.map((p) => p.body);
/** Does the browser ask before the tab is closed or reloaded? */
const asks = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
};

const realFetch = global.fetch;

beforeEach(() => {
    jest.useFakeTimers();
    installInView();
    setViewport('mobile');
    jest.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    dropWaitingMessages();
    Object.assign(net, { online: true, signedInAs: ME, answers: [], posts: [], stored: new Map(), release: null, holdNext: false });
    setOnline(true);
    global.fetch = jest.fn(network) as unknown as typeof fetch;
    conversation = { messages: [wire({})] };
    loadError = undefined;
    plainSwr.mockImplementation((key: string | null) => ({
        data: loadError || !key?.startsWith('/api/social/conversations/') ? undefined : {
            id: key.split('/').at(-1), state: 'ACCEPTED', initiatedByUserId: THEM,
            counterparty: { userId: THEM, displayName: 'Иван Петров', farmName: null },
            lastMessageAt: '2026-12-20T09:00:00.000Z', lastReadAt: '2026-12-21T00:00:00.000Z',
            olderCursor: null, hasOlder: false, ...conversation,
        },
        error: loadError, isLoading: false, mutate,
    }));
});

afterEach(() => {
    dropWaitingMessages();
    global.fetch = realFetch;
    restoreViewport();
    jest.useRealTimers();
});

describe('a message with no signal', () => {
    it.each(['desktop', 'mobile'] as const)('%s: stays in the conversation marked «Чака сигнал», and goes once the signal is back', async (viewport) => {
        setViewport(viewport);
        const { poll } = open();
        setOnline(false);
        await write('Имам 20 тона');
        expect(box()).toBe('');
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent('Чака сигнал');
        expect(net.posts).toHaveLength(0);
        // None of what is done to a message the server has.
        for (const name of [chat.replyToMessage, chat.editMessage, chat.addReaction]) {
            expect(within(rowOf('Имам 20 тона')).queryByRole('button', { name })).toBeNull();
        }

        setOnline(true);
        await wait();
        expect(bodies()).toEqual(['Имам 20 тона']);
        expect(mutate).toHaveBeenCalled();
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent('Изпратено');

        // The conversation has it now: shown once, and nothing goes again.
        conversation = { messages: [wire({}), wire({ id: 'server-1', senderUserId: ME, body: 'Имам 20 тона' })] };
        poll();
        await wait(120_000);
        expect(screen.getAllByText('Имам 20 тона')).toHaveLength(1);
        expect(waitingMessages()).toHaveLength(0);
        expect(net.posts).toHaveLength(1);
    });

    it('is kept when the browser says it is online and the request does not get out', async () => {
        open();
        net.online = false;
        await write('Имам 20 тона');
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent('Чака сигнал');
        // Back with no `online` event: tried again by itself.
        net.online = true;
        await wait(5_000);
        expect(bodies()).toEqual(['Имам 20 тона']);
    });

    it('goes at once where the browser says «offline» for ever and requests work', async () => {
        open();
        setOnline(false);
        net.online = true;
        await write('Имам 20 тона');
        expect(bodies()).toEqual(['Имам 20 тона']);
    });

    it('and one that waited there goes by itself, with no `online` event', async () => {
        open();
        setOnline(false);
        await write('Имам 20 тона');
        net.online = true;
        await wait(30_000);
        expect(bodies()).toEqual(['Имам 20 тона']);
    });

    it('keeps its buttons while the page looks for a signal, and «Изтрий» pressed then is obeyed', async () => {
        open();
        setOnline(false);
        await write('Имам 20 тона');
        // The question who is signed in hangs, as on a weak signal.
        let answer!: () => void;
        global.fetch = jest.fn(async (url: string, init?: object) => {
            if (url === '/api/offline/whoami') await new Promise<void>((resolve) => { answer = resolve; });
            return network(url, init);
        }) as unknown as typeof fetch;
        setOnline(true);
        await wait();
        const row = within(rowOf('Имам 20 тона'));
        expect(row.getByRole('status')).toHaveTextContent('Чака сигнал');
        fireEvent.click(row.getByRole('button', { name: 'Изтрий' }));
        answer();
        await wait(1_000);
        expect(net.posts).toHaveLength(0);
    });

    it('is written to nothing that outlives the page', async () => {
        const stored = jest.spyOn(Storage.prototype, 'setItem');
        open();
        setOnline(false);
        await write('тайна дума');
        await wait(60_000);
        expect(screen.getByText('тайна дума')).toBeInTheDocument();
        expect(JSON.stringify(stored.mock.calls)).not.toContain('тайна дума');
        expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain('тайна дума');
        stored.mockRestore();
    });

    it('is still there after moving to another screen and back, and goes with no screen open', async () => {
        const first = open();
        setOnline(false);
        await write('Имам 20 тона');
        first.unmount();
        const back = open();
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent('Чака сигнал');
        back.unmount();
        setOnline(true);
        await wait();
        expect(bodies()).toEqual(['Имам 20 тона']);
        expect(waitingMessages()).toHaveLength(0);
    });

    it('is shown when the conversation itself cannot be loaded', async () => {
        const first = open();
        setOnline(false);
        await write('Имам 20 тона');
        first.unmount();
        loadError = new Error('no signal');
        open();
        expect(screen.getByText(chat.loadError)).toBeInTheDocument();
        expect(screen.getByText('Имам 20 тона')).toBeInTheDocument();
    });

    it('carries its card and the message it answers', async () => {
        open();
        fireEvent.click(screen.getByRole('button', { name: chat.replyToMessage }));
        setOnline(false);
        await write('виж https://example.bg/ceni.');
        expect(within(rowOf('виж https://example.bg/ceni.')).getByRole('group', { name: chat.replyingTo }))
            .toHaveTextContent('Имате ли още пшеница?');
        setOnline(true);
        await wait();
        expect(net.posts[0]).toMatchObject({ linkUrl: 'https://example.bg/ceni', replyToMessageId: 'm1' });
    });
});

describe('order and one key', () => {
    it('keeps the order of a conversation, a message written after the signal is back included', async () => {
        open();
        setOnline(false);
        await write('първо');
        await write('второ');
        net.holdNext = true;
        setOnline(true);
        await wait();
        // «първо» is in the air. «трето» must not pass it.
        await write('трето');
        expect(box()).toBe('');
        expect(bodies()).toEqual(['първо']);
        net.release!();
        await wait();
        expect(bodies()).toEqual(['първо', 'второ', 'трето']);
        expect(new Set(net.posts.map((p) => p.idempotencyKey)).size).toBe(3);
    });

    it('one that waits in one conversation does not hold another', async () => {
        const first = open('c1');
        setOnline(false);
        await write('към първия');
        first.unmount();
        open('c2');
        await write('към втория');
        // The first gets no clear answer and has to be tried again later.
        net.answers = [{ status: 503 }];
        setOnline(true);
        await wait();
        expect(net.posts.map((p) => p.conversation)).toEqual(['c1', 'c2']);
    });

    it('a timeout is tried again under the SAME key, so it is never delivered twice', async () => {
        open();
        net.answers = ['stored, answer lost'];
        await write('Имам 20 тона');
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent('Проверява се дали е изпратено…');
        await wait(5_000);
        expect(net.posts).toHaveLength(2);
        expect(net.posts[1]!.idempotencyKey).toBe(net.posts[0]!.idempotencyKey);
        expect(net.stored.size).toBe(1);
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent('Изпратено');
    });

    it('a server that keeps failing is asked five times, then the person decides', async () => {
        open();
        net.answers = Array.from({ length: 5 }, () => ({ status: 503 }));
        await write('Имам 20 тона');
        await wait(600_000);
        expect(net.posts).toHaveLength(5);
        const row = within(rowOf('Имам 20 тона'));
        expect(row.getByRole('status')).toHaveTextContent(chat.waitingUnclear);
        fireEvent.click(row.getByRole('button', { name: chat.waitingRetry }));
        await wait();
        expect(net.posts).toHaveLength(6);
        expect(new Set(net.posts.map((p) => p.idempotencyKey)).size).toBe(1);
        expect(net.stored.size).toBe(1);
    });
});

describe('a refusal is not «no signal»', () => {
    it.each<[string, Answer, string]>([
        ['too many messages', { status: 429, code: 'RATE_LIMITED', message: 'Too many requests' }, 'Изпратихте много съобщения за кратко време. Опитайте отново по-късно.'],
        ['a second message in a request', { status: 400, code: 'DM_REQUEST_AWAITING_REPLY', message: 'Можете да изпратите едно съобщение.' }, 'Можете да изпратите едно съобщение.'],
        ['no reason given', { status: 400 }, 'Изпращането не бе успешно. Опитайте отново.'],
    ])('%s: the words stay in the box, with the reason, and nothing is tried again', async (_name, answer, said) => {
        open();
        net.answers = [answer];
        await write('Имам 20 тона');
        expect(box()).toBe('Имам 20 тона');
        expect(screen.getByText(said)).toBeInTheDocument();
        expect(waitingMessages()).toHaveLength(0);
        await wait(600_000);
        expect(net.posts).toHaveLength(1);
        expect(asks()).toBe(false);
    });

    it.each<[string, Answer, string]>([
        ['blocked or declined', { status: 404, code: 'CONVERSATION_NOT_FOUND', message: 'Този разговор не беше намерен.' }, 'Съобщението не е изпратено. Този разговор не беше намерен.'],
        ['suspended', { status: 403, code: 'ACCOUNT_SUSPENDED', message: 'Профилът Ви е спрян.' }, 'Съобщението не е изпратено. Профилът Ви е спрян.'],
        ['signed out', { status: 401, code: 'UNAUTHORIZED', message: 'Unauthorized' }, 'Съобщението не е изпратено.'],
    ])('%s: the words outlive the box, which the next reading of the conversation takes away', async (_name, answer, said) => {
        const { poll } = open();
        net.answers = [answer];
        await write('Имам 20 тона');
        loadError = new ApiClientError('x', 'X', (answer as { status: number }).status);
        poll();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(within(rowOf('Имам 20 тона')).getByRole('status').textContent).toBe(said);
        await wait(600_000);
        expect(net.posts).toHaveLength(1);
    });

    it('of a message that waited gives it back with the reason, and the ones behind it', async () => {
        open();
        setOnline(false);
        await write('първо');
        await write('второ');
        net.answers = [{ status: 404, code: 'CONVERSATION_NOT_FOUND', message: 'Този разговор не беше намерен.' }];
        setOnline(true);
        await wait(600_000);
        // «второ» was never sent on its own.
        expect(bodies()).toEqual(['първо']);
        expect(within(rowOf('първо')).getByRole('status'))
            .toHaveTextContent('Съобщението не е изпратено. Този разговор не беше намерен.');
        expect(within(rowOf('второ')).getByRole('status')).toHaveTextContent(chat.waitingBehind);
    });

    it('that comes after the person left the screen keeps the words in the conversation', async () => {
        const first = open();
        net.holdNext = true;
        net.answers = [{ status: 429, code: 'RATE_LIMITED' }];
        await write('Имам 20 тона');
        first.unmount();
        net.release!();
        await wait();
        open();
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent('Изпратихте много съобщения');
    });
});

describe('«Изтрий» on a message that waits', () => {
    it('can be taken back, is not sent meanwhile, and then is gone', async () => {
        open();
        setOnline(false);
        await write('първо');
        await write('второ');
        const press = () => fireEvent.click(within(rowOf('първо')).getByRole('button', { name: 'Изтрий' }));
        press();
        expect(screen.queryByText('първо')).toBeNull();
        setOnline(true);
        await wait();
        // Held with it, or «Отмени» would put the first sentence after the second.
        expect(net.posts).toHaveLength(0);
        await act(async () => { triggerUndo.mock.calls[0][0].undoAction(); });
        await wait();
        expect(bodies()).toEqual(['първо', 'второ']);
    });

    it('is never sent once the time to take it back is over', async () => {
        open();
        setOnline(false);
        await write('първо');
        fireEvent.click(within(rowOf('първо')).getByRole('button', { name: 'Изтрий' }));
        await act(async () => { await triggerUndo.mock.calls[0][0].action(); });
        setOnline(true);
        await wait(600_000);
        expect(net.posts).toHaveLength(0);
        expect(waitingMessages()).toHaveLength(0);
    });
});

describe('whose message it is', () => {
    const writeOffline = async () => {
        open();
        setOnline(false);
        await write('Имам 20 тона');
    };

    it('is never sent when somebody else is signed in here now', async () => {
        await writeOffline();
        net.signedInAs = 'user-other';
        setOnline(true);
        await wait(600_000);
        expect(net.posts).toHaveLength(0);
        expect(waitingMessages()).toHaveLength(0);
    });

    it('is given back, not sent, when the session has ended', async () => {
        await writeOffline();
        net.signedInAs = null;
        setOnline(true);
        await wait(600_000);
        expect(net.posts).toHaveLength(0);
        expect(within(rowOf('Имам 20 тона')).getByRole('status')).toHaveTextContent(chat.waitingNotSent);
    });

    it('waits when nobody can say who is signed in', async () => {
        await writeOffline();
        const real = global.fetch;
        global.fetch = jest.fn(async (url: string, init?: object) =>
            url === '/api/offline/whoami' ? json(502, {}) : network(url, init)) as unknown as typeof fetch;
        setOnline(true);
        await wait(60_000);
        expect(net.posts).toHaveLength(0);
        global.fetch = real;
        await wait(60_000);
        expect(bodies()).toEqual(['Имам 20 тона']);
    });

    it('is dropped by a sign-out that ended the session, in this tab', async () => {
        await writeOffline();
        setOnline(true);
        // Held before the first attempt, so the sign-out finds it waiting.
        net.online = false;
        await wait();
        signOut.mockResolvedValue({ url: '/#out' });
        const leaving = signOutAndPurge();
        await wait(5_000);
        await leaving;
        expect(waitingMessages()).toHaveLength(0);
        expect(asks()).toBe(false);
        net.online = true;
        await wait(600_000);
        expect(net.posts).toHaveLength(0);
    });

    it('is KEPT by a sign-out that could not reach the server: the person is still here', async () => {
        await writeOffline();
        signOut.mockRejectedValue(new TypeError('Failed to fetch'));
        const leaving = signOutAndPurge().catch(() => 'failed');
        await wait(5_000);
        expect(await leaving).toBe('failed');
        expect(waitingMessages()).toHaveLength(1);
    });

    it('is dropped by a screen that ended the session itself', async () => {
        await writeOffline();
        const purge = purgeDeviceCaches();
        await wait(5_000);
        await purge;
        expect(waitingMessages()).toHaveLength(0);
    });

    it('is dropped by a sign-out in another tab', async () => {
        await writeOffline();
        const tell = (trigger: string) => window.dispatchEvent(new StorageEvent('storage', {
            key: 'nextauth.message',
            newValue: JSON.stringify({ event: 'session', data: { trigger }, timestamp: 1 }),
        }));
        act(() => { tell('getSession'); });
        expect(waitingMessages()).toHaveLength(1);
        act(() => { tell('signout'); });
        expect(waitingMessages()).toHaveLength(0);
        expect(screen.queryByText('Имам 20 тона')).toBeNull();
    });

    it('is not shown to another person on the same page', async () => {
        await writeOffline();
        render(
            <TooltipProvider>
                <DmConversationClient conversationId="c1" myUserId="user-other" personBlocksEnabled={false} />
            </TooltipProvider>,
        );
        expect(waitingMessages()).toHaveLength(0);
    });
});

describe('leaving the page', () => {
    it('is asked about only while something would be lost', async () => {
        open();
        expect(asks()).toBe(false);
        setOnline(false);
        await write('Имам 20 тона');
        expect(asks()).toBe(true);
        setOnline(true);
        await wait();
        expect(asks()).toBe(false);
    });
});

describe('a conversation nobody has written in', () => {
    beforeEach(() => {
        conversation = { state: 'REQUEST', initiatedByUserId: ME, lastMessageAt: null, messages: [] };
    });

    it('lets the one who opened it write the first message, and only one while it waits', async () => {
        open();
        setOnline(false);
        await write('Добър ден');
        expect(screen.getByText('Добър ден')).toBeInTheDocument();
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(screen.getByText(chat.awaitingAcceptance)).toBeInTheDocument();
    });

    it('has the message in the list of conversations, which does not have the conversation yet', async () => {
        const view = open();
        setOnline(false);
        await write('Добър ден');
        view.unmount();
        const list = render(<ThreadsClient exchange={false} directMessages />);
        const link = screen.getByRole('link', { name: /Иван Петров/ });
        expect(link).toHaveAttribute('href', '/t/acme/exchange/threads/dm/c1');
        expect(link).toHaveTextContent('Чака сигнал');
        net.answers = [{ status: 403, code: 'X_REFUSED', message: 'Не.' }];
        setOnline(true);
        await wait();
        expect(screen.getByRole('link', { name: /Иван Петров/ })).toHaveTextContent('Има неизпратено съобщение');
        list.unmount();
    });
});
