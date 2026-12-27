/**
 * «Минали разговори» in the assistant's panel (#3903).
 *
 * What a careless change breaks: a question that goes to another conversation
 * than the one on the screen, a transcript that opens something by itself, and
 * a chosen conversation that arrives after the person went back.
 */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { toast, Toaster } from 'sonner';
import { SWRConfig } from 'swr';
import type { AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';

const push = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push }),
    usePathname: () => '/t/acme/journal',
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantContext: () => ({ permissions: { canWrite: true }, appPermissions: { documents: { upload: true } } }),
    useExactMoneyFormatter: () => String,
}));
jest.mock('@/components/ai/ai-consent', () => ({ useAiConsentGate: () => ({ ensure: async () => true, dialog: null }) }));
const asked = jest.fn();
let answer: AssistantStreamEvent[] = [];
let until: Promise<void> = Promise.resolve();
jest.mock('@/components/assistant/ask', () => ({
    askAssistant: async function* (...args: unknown[]) {
        asked(...args);
        await until;
        yield* answer;
    },
}));
const apiGet = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
}));

import { AssistantPanel } from '@/components/assistant/AssistantPanel';
import { conversations, forgetConversations, setDeleting } from '@/components/assistant/kept-conversations';
import { useAssistant } from '@/components/assistant/use-assistant';
import { __resetPendingUndoToastsForTest } from '@/components/ui/hooks/use-toast-with-undo';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const W = messages.assistantPanel;
const L = messages.account.assistantConversations;
const LIST = '/api/account/assistant-conversations';
const DONE: AssistantStreamEvent = { type: 'done', truncatedAny: false, partialAny: false };
const HERE = { slug: 'acme', name: 'Тест Агро' };
const THERE = { slug: 'other', name: 'Друго стопанство' };

const row = (id: string, opening: string | null, farm = HERE) => ({
    id, opening, farm, turns: 2, startedAt: '2026-12-01T08:00:00.000Z', lastTurnAt: '2026-12-01T08:05:00.000Z',
});
const detail = (id: string, items: { role: string; text: string | null }[], more = {}) => ({
    id, items, truncated: false, farm: HERE, ...more,
});
const TALK = [
    { role: 'user', text: 'Кога сеем рапица?' },
    { role: 'assistant', text: 'До **края** на септември. [Отвори](/t/acme/planning)' },
];
let list: ReturnType<typeof row>[] | Error;
let details: Record<string, () => Promise<unknown>>;

const page = (open = true, memory = true) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0, shouldRetryOnError: false }}>
        <NextIntlClientProvider locale="en" messages={messages}>
            <TooltipProvider>
                <AssistantPanel farmSlug="acme" open={open} onClose={onClose} memory={memory} />
            </TooltipProvider>
        </NextIntlClientProvider>
    </SWRConfig>
);
const onClose = jest.fn();
let cache = new Map();
let clock: jest.SpyInstance;
let now = 0;

/** The next press is no longer the second half of a double click. */
const later = () => (now += 1000);
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
async function openList() {
    later();
    press(L.title);
    await screen.findByRole('heading', { name: L.title });
    later();
}
async function reopen(name: RegExp) {
    await openList();
    fireEvent.click(await screen.findByRole('button', { name }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: L.title })).toBeNull());
}
async function ask(question: string) {
    fireEvent.change(screen.getByLabelText(W.question), { target: { value: question } });
    press(W.send);
    await waitFor(() => expect(asked).toHaveBeenCalled());
}

beforeEach(() => {
    jest.clearAllMocks();
    conversations.clear();
    for (const id of ['c1', 'c2', 'c3']) setDeleting(id, false);
    cache = new Map();
    now = 1_000_000;
    clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    until = Promise.resolve();
    answer = [{ type: 'conversation', conversationId: 'c1' }, { type: 'answer', text: 'Ново.' }, DONE];
    list = [row('c1', 'Кога сеем рапица?'), row('c2', null), row('c3', 'Цени на царевица', THERE)];
    details = { c1: async () => detail('c1', TALK) };
    apiGet.mockImplementation(async (url: string) => {
        if (url === LIST) {
            if (list instanceof Error) throw list;
            return { conversations: list };
        }
        return details[url.slice(LIST.length + 1)]();
    });
    apiDelete.mockResolvedValue({ ok: true });
    setViewport('desktop');
});
afterEach(() => {
    clock.mockRestore();
    __resetPendingUndoToastsForTest();
    toast.dismiss();
    restoreViewport();
});

it('is not there while the memory is off, and asks for nothing', () => {
    render(page(true, false));
    expect(screen.queryByRole('button', { name: L.title })).toBeNull();
    expect(apiGet).not.toHaveBeenCalled();
});

describe.each(['desktop', 'mobile'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('lists them, shows one, and the next question continues that one', async () => {
        render(page());
        await openList();
        // The names tell which one, whose, and what the small button deletes.
        const rows = await screen.findAllByRole('listitem');
        expect(rows).toHaveLength(3);
        expect(rows[1]).toHaveTextContent(L.noOpening);
        expect(rows[0]).not.toHaveTextContent(HERE.name);
        expect(rows[2]).toHaveTextContent(THERE.name);
        expect(within(rows[0]).getByRole('button', { name: L.delete })).toHaveAccessibleDescription('Кога сеем рапица?');
        expect(screen.getByRole('heading', { name: L.title })).toHaveFocus();

        fireEvent.click(within(rows[0]).getByRole('button', { name: /Кога сеем/ }));
        expect(await screen.findByText('края')).toBeInTheDocument();
        expect(screen.getByLabelText(W.question)).toHaveFocus();
        expect(asked).not.toHaveBeenCalled();
        await ask('А ечемик?');
        expect(asked.mock.calls[0][1]).toMatchObject({ question: 'А ечемик?', conversationId: 'c1' });
        expect(await screen.findByText('Ново.')).toBeInTheDocument();
        expect(screen.getByText('края')).toBeInTheDocument();
        expect(screen.queryByText(W.past.notContinued)).toBeNull();
    });
});

it('opens nothing from an old answer: its words are only words', async () => {
    render(page());
    await reopen(/Кога сеем/);
    const turn = screen.getByTestId('assistant-turn');
    expect(within(turn).queryAllByRole('button')).toHaveLength(0);
    expect(within(turn).queryAllByRole('link')).toHaveLength(0);
    expect(push).not.toHaveBeenCalled();
});

it('says what of an old conversation is not there', async () => {
    details.c1 = async () =>
        detail(
            'c1',
            [
                { role: 'assistant', text: 'Отговор без въпрос.' },
                { role: 'user', text: 'Без отговор' },
                { role: 'user', text: 'С нечетим отговор' },
                { role: 'assistant', text: null },
            ],
            { truncated: true },
        );
    render(page());
    await reopen(/Кога сеем/);
    const turns = screen.getAllByTestId('assistant-turn');
    expect(turns).toHaveLength(3);
    expect(turns[0]).toHaveTextContent(W.past.earlierQuestion);
    expect(turns[0]).toHaveTextContent('Отговор без въпрос.');
    expect(turns[1]).toHaveTextContent(W.failed['not-kept']);
    expect(turns[2]).toHaveTextContent(W.past.unreadable);
    expect(screen.getByText(W.past.earlierLeftOut)).toBeInTheDocument();
});

it('reads one of another farm, and offers no question that would begin a new one', async () => {
    details.c3 = async () => detail('c3', TALK, { farm: THERE });
    render(page());
    await reopen(/Цени на царевица/);
    const said = screen.getByText(W.past.otherFarm.replace('{farm}', THERE.name));
    expect(said.closest('[tabindex="-1"]')).toHaveFocus();
    expect(screen.queryByLabelText(W.question)).toBeNull();
    expect(screen.queryByRole('button', { name: W.attachment.attach })).toBeNull();
    press(W.newConversation);
    expect(screen.getByLabelText(W.question)).toHaveFocus();
    await ask('Тук');
    expect(asked.mock.calls[0][1]).toMatchObject({ conversationId: undefined });
});

it('says it, and takes the old one off the screen, when the server could not continue it', async () => {
    answer = [{ type: 'conversation', conversationId: 'fresh' }, { type: 'answer', text: 'Ново.' }, DONE];
    render(page());
    await reopen(/Кога сеем/);
    await ask('А ечемик?');
    expect(await screen.findByText(W.past.notContinued)).toBeInTheDocument();
    expect(screen.queryByText('края')).toBeNull();
    expect(screen.getByText('А ечемик?')).toBeInTheDocument();
    expect(await screen.findByText('Ново.')).toBeInTheDocument();
    // From here on it is the new one, and it is said once.
    asked.mockClear();
    await ask('И още');
    expect(asked.mock.calls[0][1]).toMatchObject({ conversationId: 'fresh' });
    expect(screen.getAllByText(W.past.notContinued)).toHaveLength(1);
});

it('leaves an answer running behind the list, opens no page from it, and stops it for another conversation', async () => {
    let letGo = () => {};
    until = new Promise((resolve) => (letGo = resolve));
    answer = [
        { type: 'conversation', conversationId: 'now' },
        { type: 'answer', text: 'Отварям.', open: { key: 'tasks', label: 'Задачи', params: {}, web: '/farm-tasks', mode: 'now' } },
        DONE,
    ];
    render(page());
    await ask('Отвори задачите');
    await openList();
    await act(async () => letGo());
    expect(push).not.toHaveBeenCalled();
    press(W.past.back);
    expect(await screen.findByText(W.held)).toBeInTheDocument();

    until = new Promise((resolve) => (letGo = resolve));
    answer = [{ type: 'conversation', conversationId: 'now' }, { type: 'answer', text: 'Закъсняло.' }, DONE];
    await ask('Втори');
    await reopen(/Кога сеем/);
    expect((asked.mock.calls[1][2] as AbortSignal).aborted).toBe(true);
    await act(async () => letGo());
    expect(screen.queryByText('Закъсняло.')).toBeNull();
    await ask('Трети');
    expect(asked.mock.calls.at(-1)?.[1]).toMatchObject({ conversationId: 'c1' });
});

it('keeps the conversation when the person goes back before the chosen one has come', async () => {
    let come: (value: unknown) => void = () => {};
    details.c1 = () => new Promise((resolve) => (come = resolve));
    answer = [{ type: 'conversation', conversationId: 'now' }, { type: 'answer', text: 'Ново.' }, DONE];
    render(page());
    await ask('Първи');
    await screen.findByText('Ново.');
    await openList();
    fireEvent.click(await screen.findByRole('button', { name: /Кога сеем/ }));
    expect(screen.getByText(W.past.loading)).toBeInTheDocument();
    press(W.past.back);
    await act(async () => come(detail('c1', TALK)));
    expect(screen.getByText('Първи')).toBeInTheDocument();
    expect(screen.queryByText('края')).toBeNull();
});

it('does not fall out of the list on the second press of a double click', async () => {
    render(page());
    await ask('Първи');
    await screen.findByText('Ново.');
    press(L.title);
    press(W.newConversation);
    expect(screen.getByRole('heading', { name: L.title })).toBeInTheDocument();
    later();
    press(W.past.back);
    expect(screen.getByText('Първи')).toBeInTheDocument();
});

describe.each(['desktop', 'mobile'] as const)('the buttons over the conversation, on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    // Owner, 2026-12-27: beside the way out and at the right, as on the phone.
    it('are the way out, the old ones and a new one, in that order', async () => {
        render(page());
        const [out, old, fresh] = [W.close, L.title, W.newConversation].map((name) => screen.getByRole('button', { name }));
        expect(out.compareDocumentPosition(old)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(old.compareDocumentPosition(fresh)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        fireEvent.click(out);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('begin a new one only where there is one to leave, and put the question next', async () => {
        render(page());
        expect(screen.getByRole('button', { name: W.newConversation })).toBeDisabled();
        await ask('Първи');
        await screen.findByText('Ново.');
        press(W.newConversation);
        expect(screen.queryByText('Първи')).toBeNull();
        expect(screen.getByLabelText(W.question)).toHaveFocus();
        expect(screen.getByRole('button', { name: W.newConversation })).toBeDisabled();
        await ask('Втори');
        expect(asked.mock.calls.at(-1)?.[1]).toMatchObject({ conversationId: undefined });
    });

    it('close the list the way they opened it, but not on a double click', async () => {
        render(page());
        press(L.title);
        press(L.title);
        expect(screen.getByRole('heading', { name: L.title })).toBeInTheDocument();
        later();
        press(L.title);
        expect(screen.queryByRole('heading', { name: L.title })).toBeNull();
        press(L.title);
        expect(screen.queryByRole('heading', { name: L.title })).toBeNull();
        expect(screen.getByLabelText(W.question)).toBeInTheDocument();
    });
});

it('is on the conversation when the panel is opened again', async () => {
    const { rerender } = render(page());
    await openList();
    rerender(page(false));
    rerender(page());
    expect(screen.queryByRole('heading', { name: L.title })).toBeNull();
    expect(screen.getByLabelText(W.question)).toBeInTheDocument();
});

describe('what does not load', () => {
    /** The pressed button goes, and must not take the keyboard out of the panel. */
    const retry = () => {
        screen.getByRole('button', { name: W.past.retry }).focus();
        press(W.past.retry);
        expect(screen.getByRole('heading', { name: L.title })).toHaveFocus();
    };
    const fault = () => new ApiClientError('Internal server error', 'INTERNAL', 500);

    it('the list: is said, and can be tried again; it is not «none»', async () => {
        list = fault();
        render(page());
        await openList();
        expect(await screen.findByText(W.past.listFailed)).toBeInTheDocument();
        expect(screen.queryByText(L.emptyTitle)).toBeNull();
        list = [];
        retry();
        expect(await screen.findByText(L.emptyTitle)).toBeInTheDocument();
    });

    it('one conversation: is said, and can be tried again', async () => {
        details.c1 = async () => Promise.reject(fault());
        render(page());
        await openList();
        fireEvent.click(await screen.findByRole('button', { name: /Кога сеем/ }));
        expect(await screen.findByText(W.past.openFailed)).toBeInTheDocument();
        await act(async () => retry());
        expect(await screen.findByText(W.past.openFailed)).toBeInTheDocument();
        details.c1 = async () => detail('c1', TALK);
        retry();
        expect(await screen.findByText('края')).toBeInTheDocument();
    });

    it('one deleted meanwhile: says so, and its row goes', async () => {
        details.c1 = async () => {
            list = (list as ReturnType<typeof row>[]).slice(1);
            throw new ApiClientError('Този разговор не беше намерен.', 'CONVERSATION_NOT_FOUND', 404);
        };
        render(page());
        await openList();
        const its = await screen.findByRole('button', { name: /Кога сеем/ });
        its.focus();
        fireEvent.click(its);
        expect(await screen.findByText('Този разговор не беше намерен.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: W.past.retry })).toBeNull();
        await waitFor(() => expect(screen.queryByRole('button', { name: /Кога сеем/ })).toBeNull());
        expect(screen.getByRole('heading', { name: L.title })).toHaveFocus();
    });
});

/** The five seconds of «Върни» pass after `during`. */
async function letWindowClose(during: () => unknown) {
    jest.useFakeTimers({ doNotFake: ['Date'] });
    try {
        await during();
        await act(async () => jest.advanceTimersByTime(5000));
        await act(async () => jest.advanceTimersByTime(100));
    } finally {
        jest.useRealTimers();
    }
}

describe('deleting one', () => {
    const removeFirst = async () => {
        await openList();
        fireEvent.click((await screen.findAllByRole('button', { name: L.delete }))[0]);
        await waitFor(() => expect(screen.queryByRole('button', { name: /Кога сеем/ })).toBeNull());
        expect(screen.getByRole('heading', { name: L.title })).toHaveFocus();
    };

    it('waits, hidden, also in the list opened again; then it goes, and so does the open one', async () => {
        render(page());
        await reopen(/Кога сеем/);
        jest.useFakeTimers({ doNotFake: ['Date'] });
        try {
            press(L.title);
            later();
            fireEvent.click(screen.getAllByRole('button', { name: L.delete })[0]);
            await act(async () => jest.advanceTimersByTime(1000));
            expect(apiDelete).not.toHaveBeenCalled();
            // Nothing can be asked in it while it is on its way out.
            expect(screen.queryByRole('button', { name: W.past.back })).toBeNull();
            press(W.newConversation);
            expect(screen.queryByText('края')).toBeNull();
            press(L.title);
            await act(async () => undefined);
            expect(screen.queryByRole('button', { name: /Кога сеем/ })).toBeNull();
            await act(async () => jest.advanceTimersByTime(5000));
            await act(async () => undefined);
            later();
            press(W.newConversation);
        } finally {
            jest.useRealTimers();
        }
        expect(apiDelete).toHaveBeenCalledWith(`${LIST}/c1`);
        expect(screen.queryByText('края')).toBeNull();
        await ask('Нов');
        expect(asked.mock.calls[0][1]).toMatchObject({ conversationId: undefined });
    });

    it('comes back with «Върни», and nothing is sent', async () => {
        render(<>{page()}<Toaster /></>);
        await removeFirst();
        fireEvent.click(await screen.findByRole('button', { name: L.undo }));
        expect(await screen.findByRole('button', { name: /Кога сеем/ })).toBeInTheDocument();
        expect(apiDelete).not.toHaveBeenCalled();
    });

    it('comes back when the server did not delete it, and that is said', async () => {
        apiDelete.mockRejectedValue(new ApiClientError('Internal server error', 'INTERNAL', 500));
        render(<>{page()}<Toaster /></>);
        await openList();
        await screen.findByRole('button', { name: /Кога сеем/ });
        await letWindowClose(() => fireEvent.click(screen.getAllByRole('button', { name: L.delete })[0]));
        expect(await screen.findByText(L.notDeleted)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Кога сеем/ })).toBeInTheDocument();
    });
});

describe('a deleted one stays away', () => {
    const rows = () => screen.queryAllByRole('button', { name: L.delete }).length;
    const bin = (nth = 0) => fireEvent.click(screen.getAllByRole('button', { name: L.delete })[nth]);

    it('takes only the one named in the message on a double click', async () => {
        list = [row('c1', 'Кога сеем рапица? '.repeat(20)), ...(list as ReturnType<typeof row>[]).slice(1)];
        render(<>{page()}<Toaster /></>);
        await openList();
        await screen.findByRole('button', { name: /Кога сеем/ });
        bin();
        now += 150;
        bin();
        expect(rows()).toBe(2);
        expect(await screen.findByText(/^Conversation deleted: “Кога сеем рапица\?.{20,60}…”$/)).toBeInTheDocument();
        later();
        bin();
        expect(rows()).toBe(1);
    });

    it('when the list could not be read again, and when it had been left meanwhile', async () => {
        render(page());
        await openList();
        await screen.findByRole('button', { name: /Кога сеем/ });
        await letWindowClose(() => {
            bin();
            list = new ApiClientError('Internal server error', 'INTERNAL', 500);
        });
        expect(apiDelete).toHaveBeenCalledWith(`${LIST}/c1`);
        expect(rows()).toBe(2);
        apiGet.mockImplementation(() => new Promise(() => {}));
        later();
        press(W.newConversation);
        press(L.title);
        expect(rows()).toBe(2);
    });

    it('in another farm, whose list is read anew', async () => {
        const first = render(page());
        await openList();
        await screen.findByRole('button', { name: /Кога сеем/ });
        bin();
        first.unmount();
        cache = new Map();
        render(page());
        await openList();
        await screen.findByRole('button', { name: /Цени на царевица/ });
        expect(rows()).toBe(2);
    });

    it('and what is asked meanwhile is a new conversation, which outlives it', async () => {
        const { rerender } = render(page());
        await reopen(/Кога сеем/);
        await openList();
        await letWindowClose(async () => {
            bin();
            // Closed and opened, the panel is on the conversation, not on the list.
            rerender(page(false));
            rerender(page());
            answer = [{ type: 'conversation', conversationId: 'fresh' }, { type: 'answer', text: 'Ново.' }, DONE];
            await ask('Нов въпрос');
        });
        expect(asked.mock.calls[0][1]).toMatchObject({ question: 'Нов въпрос', conversationId: undefined });
        expect(apiDelete).toHaveBeenCalledWith(`${LIST}/c1`);
        expect(screen.getByText('Нов въпрос')).toBeInTheDocument();
    });

    it('but the open one is back on the screen with «Върни»', async () => {
        render(<>{page()}<Toaster /></>);
        await reopen(/Кога сеем/);
        await openList();
        bin();
        expect(screen.queryByRole('button', { name: W.past.back })).toBeNull();
        fireEvent.click(await screen.findByRole('button', { name: L.undo }));
        fireEvent.click(await screen.findByRole('button', { name: W.past.back }));
        expect(screen.getByText('края')).toBeInTheDocument();
        await ask('А ечемик?');
        expect(asked.mock.calls[0][1]).toMatchObject({ conversationId: 'c1' });
    });
});

describe('the one that is already open', () => {
    const open: AssistantStreamEvent = {
        type: 'answer',
        text: 'Готово.',
        open: { key: 'tasks', label: 'Задачи', params: {}, web: '/farm-tasks', mode: 'button' } as never,
    };

    it('is shown as it was, with its buttons, and a double click does not press them', async () => {
        answer = [{ type: 'conversation', conversationId: 'c1' }, open, DONE];
        render(page());
        await ask('Къде са задачите?');
        await screen.findByRole('button', { name: /Задачи/ });
        await openList();
        const its = await screen.findByRole('button', { name: /Кога сеем/ });
        expect(its).toHaveTextContent(W.past.current);
        fireEvent.click(its);
        fireEvent.click(screen.getByRole('button', { name: /Задачи/ }));
        expect(push).not.toHaveBeenCalled();
        later();
        fireEvent.click(screen.getByRole('button', { name: /Задачи/ }));
        expect(push).toHaveBeenCalledWith('/t/acme/farm-tasks');
        expect(apiGet).not.toHaveBeenCalledWith(`${LIST}/c1`);
    });

    it('goes on with its running answer', async () => {
        render(page());
        await ask('Първи');
        await screen.findByText('Ново.');
        let letGo = () => {};
        until = new Promise((resolve) => (letGo = resolve));
        answer = [{ type: 'conversation', conversationId: 'c1' }, { type: 'answer', text: 'Второ.' }, DONE];
        await ask('Втори');
        await openList();
        fireEvent.click(await screen.findByRole('button', { name: /Кога сеем/ }));
        expect((asked.mock.calls[1][2] as AbortSignal).aborted).toBe(false);
        await act(async () => letGo());
        expect(await screen.findByText('Второ.')).toBeInTheDocument();
    });
});

describe('the hook', () => {
    it('sends the id of the reopened conversation, and has it again in this farm only', async () => {
        answer = [{ type: 'conversation', conversationId: 'c9' }, { type: 'answer', text: 'Да.' }, DONE];
        const first = renderHook(() => useAssistant('acme', () => true));
        act(() => first.result.current.reopen(detail('c9', TALK) as never));
        await act(async () => void (await first.result.current.ask('Още?')));
        expect(asked.mock.calls[0][1]).toMatchObject({ conversationId: 'c9' });
        first.unmount();

        const elsewhere = renderHook(() => useAssistant('other', () => true));
        expect(elsewhere.result.current.turns).toHaveLength(0);
        elsewhere.unmount();

        const again = renderHook(() => useAssistant('acme', () => true));
        expect(again.result.current.turns[0].question).toBe('Кога сеем рапица?');
    });

    it('forgets a deleted conversation, here and where another farm still holds it', () => {
        conversations.set('other', { turns: [], id: 'c9' });
        conversations.set('third', { turns: [], id: 'c8' });
        const { result } = renderHook(() => useAssistant('acme', () => true));
        act(() => result.current.reopen(detail('c9', TALK) as never));
        act(() => forgetConversations('c9'));
        expect(result.current.turns).toHaveLength(0);
        expect(conversations.has('other')).toBe(false);
        expect(conversations.has('third')).toBe(true);
        act(() => result.current.reopen(detail('c7', TALK) as never));
        act(() => forgetConversations());
        expect(result.current.turns).toHaveLength(0);
        expect(conversations.has('third')).toBe(false);
    });
});
