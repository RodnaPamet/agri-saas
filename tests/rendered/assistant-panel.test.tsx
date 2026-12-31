/**
 * The assistant on the website (#3903).
 *
 * What a careless change breaks: a question sent before the person agreed to
 * the AI features, a page opened over fields they had filled, a form that opens
 * empty, and an advert without the wording the law asks for beside it.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';

const push = jest.fn();
let pathname = '/t/acme/journal';
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push }),
    usePathname: () => pathname,
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantContext: () => ({ permissions: { canWrite: true }, appPermissions: { documents: { upload: true } } }),
    useExactMoneyFormatter: () => String,
}));
const ensure = jest.fn();
jest.mock('@/components/ai/ai-consent', () => ({ useAiConsentGate: () => ({ ensure, dialog: null }) }));
const asked = jest.fn();
let answer: AssistantStreamEvent[] = [];
/** The answer comes when this does. */
let until: Promise<void> = Promise.resolve();
jest.mock('@/components/assistant/ask', () => ({
    askAssistant: async function* (...args: unknown[]) {
        asked(...args);
        await until;
        yield* answer;
    },
}));

import { AssistantPanel } from '@/components/assistant/AssistantPanel';
import { conversations } from '@/components/assistant/kept-conversations';
import { Modal } from '@/components/ui/modal';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';
import { FORM_START_KEY } from '@/lib/assistant/form-start';
import { holdUnsaved } from '@/lib/unsaved/registry';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const W = messages.assistantPanel;
const DONE: AssistantStreamEvent = { type: 'done', truncatedAny: false, partialAny: false };
const onClose = jest.fn();

const page = (open = true, form: React.ReactNode = null) => (
    <NextIntlClientProvider locale="en" messages={messages}>
        <TooltipProvider>
            <input aria-label="поле на страницата" />
            {form}
            <AssistantPanel farmSlug="acme" open={open} onClose={onClose} />
        </TooltipProvider>
    </NextIntlClientProvider>
);
function show() {
    window.history.replaceState(null, '', '/t/acme/journal');
    return render(page());
}
/** Holds the answer until it is let go. */
function holdAnswer() {
    let letGo = () => {};
    until = new Promise((resolve) => (letGo = resolve));
    return () => act(async () => letGo());
}
/** What was typed is noted once the page has drawn. */
const typedOnPage = async (value = 'нещо') => {
    fireEvent.input(screen.getByLabelText('поле на страницата'), { target: { value } });
    await act(() => new Promise((resolve) => setTimeout(resolve)));
};

async function ask(question = 'Какво има за днес?') {
    fireEvent.change(screen.getByLabelText(W.question), { target: { value: question } });
    fireEvent.click(screen.getByRole('button', { name: W.send }));
    await waitFor(() => expect(asked).toHaveBeenCalled());
}

beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
    conversations.clear();
    pathname = '/t/acme/journal';
    until = Promise.resolve();
    ensure.mockResolvedValue(true);
    answer = [{ type: 'conversation', conversationId: 'c1' }, { type: 'answer', text: 'Имате **три** задачи.' }, DONE];
    setViewport('desktop');
});
afterEach(() => restoreViewport());

const target = (mode: 'now' | 'tap') =>
    ({ key: 'tasks', label: 'Задачи', params: {}, web: '/farm-tasks?due=overdue', mode }) as const;

it('sends the question with the page, and continues the conversation', async () => {
    show();
    await ask();
    expect(await screen.findByText('три')).toBeInTheDocument();
    expect(asked.mock.calls[0].slice(0, 2)).toEqual([
        'acme',
        { question: 'Какво има за днес?', pageContext: { route: '/t/[tenantSlug]/journal' }, conversationId: undefined },
    ]);
    await ask('А утре?');
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    expect(asked.mock.calls[1][1]).toMatchObject({ conversationId: 'c1' });
});

it('sends nothing, and keeps what was written, when the person does not agree', async () => {
    ensure.mockResolvedValue(false);
    show();
    fireEvent.change(screen.getByLabelText(W.question), { target: { value: 'Въпрос' } });
    fireEvent.click(screen.getByRole('button', { name: W.send }));
    await waitFor(() => expect(ensure).toHaveBeenCalled());
    expect(asked).not.toHaveBeenCalled();
    expect(screen.getByLabelText(W.question)).toHaveValue('Въпрос');
});

it('offers every file of the answer, and makes one only when it is pressed (#3900)', async () => {
    const campaign = (label: string, of: string) => ({ kind: 'farm-campaign' as const, label, campaign: of });
    const first = campaign('Дневник 2025–2026', '2025-2026');
    const pack = { kind: 'file' as const, label: 'Файлове за СЕУ', method: 'GET' as const, path: '/agro/exports/seu', fileType: 'zip' as const };
    answer = [{ type: 'answer', text: 'Готови са.', document: first, documents: [first, campaign('Дневник 2026–2027', '2026-2027'), pack] }, DONE];
    global.fetch = jest.fn(async () => ({
        ok: false, status: 400, headers: new Headers(), json: async () => ({ error: { code: 'TERMINAL_EXPORT_TOO_MANY_PARCELS', message: 'Твърде много парцели.' } }),
    })) as unknown as typeof fetch;
    show();
    await ask('дай ми файловете');
    expect(await screen.findByRole('button', { name: 'Дневник 2025–2026' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Дневник 2026–2027' })).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Файлове за СЕУ' }));
    // The file's own route has the last word, and its reason is shown.
    expect(await screen.findByText('Твърде много парцели.')).toBeInTheDocument();
    expect(jest.mocked(global.fetch).mock.calls[0]?.[0]).toMatch(/\/agro\/exports\/seu$/);
});

it('opens the page it was asked for', async () => {
    answer = [{ type: 'answer', text: 'Отварям.', open: target('now') }, DONE];
    show();
    await ask();
    await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/farm-tasks?due=overdue'));
    expect(onClose).not.toHaveBeenCalled();
});

it('never leaves filled fields without asking', async () => {
    answer = [{ type: 'answer', text: 'Отварям.', open: target('now') }, DONE];
    show();
    await typedOnPage();
    await ask();
    expect(await screen.findByText(W.held)).toBeInTheDocument();
    const button = await screen.findByRole('button', { name: 'Задачи' });
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect((await screen.findAllByText(W.leaveBody)).length).toBeGreaterThan(0);
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: W.leaveConfirm }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/t/acme/farm-tasks?due=overdue'));
});

it('opens a filled form on its page, and saves nothing', async () => {
    answer = [
        {
            type: 'answer',
            text: 'Готово.',
            proposals: [
                { id: 'p1', kind: 'page_form', draft: { form: 'variety', web: '/planning/varieties', name: 'Авеню' } },
                // Only the phone records a sowing: that is said, with no button.
                { id: 'p2', kind: 'treatment', draft: { kind: 'SEED', productName: 'Авеню' } },
            ],
        },
        DONE,
    ];
    show();
    await ask();
    expect(await screen.findByText(W.formOnPhone)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: W.openForm }));
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    const stored = JSON.parse(window.sessionStorage.getItem(FORM_START_KEY) ?? 'null');
    expect(stored).toMatchObject({ page: push.mock.calls[0][0], draft: { form: 'variety', name: 'Авеню' } });
});

it('shows an advert apart from the answer, with its safety wording', async () => {
    answer = [
        {
            type: 'answer',
            text: 'Ето.',
            promotions: [
                { id: 'a1', company: 'Тестова фирма', product: 'Продукт', details: null, validTo: null, safetyWording: 'Използвайте предпазливо.' },
            ],
        },
        DONE,
    ];
    show();
    await ask();
    const advert = await screen.findByTestId('assistant-promotion');
    expect(advert).toHaveTextContent('Promotion from Тестова фирма');
    expect(advert).toHaveTextContent('Използвайте предпазливо.');
});

it('says when part of the data was left out, after a halt as well (#2649)', async () => {
    answer = [
        { type: 'answer', text: 'Ето.' },
        { type: 'halt', code: 'ASSISTANT_TIME_BUDGET', message: 'Спрях по-рано.' },
        { type: 'done', truncatedAny: true, partialAny: true },
    ];
    show();
    await ask();
    expect(await screen.findByText(W.partial)).toBeInTheDocument();
    expect(screen.getByText(W.truncated)).toBeInTheDocument();
    expect(screen.getByText('Спрях по-рано.')).toBeInTheDocument();
});

it('starts a new conversation without the old one', async () => {
    show();
    await ask();
    fireEvent.click(await screen.findByRole('button', { name: W.newConversation }));
    expect(screen.getByText(W.intro)).toBeInTheDocument();
    asked.mockClear();
    await ask('Нов въпрос');
    expect(asked.mock.calls[0][1]).toMatchObject({ conversationId: undefined });
});

it('gets out of the way of the page it opens on a small screen', async () => {
    setViewport('mobile');
    answer = [{ type: 'answer', text: 'Отварям.', open: target('now') }, DONE];
    show();
    await ask();
    await waitFor(() => expect(push).toHaveBeenCalled());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
});

describe('a page never opens by itself', () => {
    const opens: AssistantStreamEvent[] = [{ type: 'answer', text: 'Отварям.', open: target('now') }, DONE];

    it('over a window opened while the answer was coming', async () => {
        answer = opens;
        const letGo = holdAnswer();
        const { rerender } = show();
        await ask();
        rerender(
            page(
                true,
                <Modal showModal setShowModal={jest.fn()} isDirty={false} title="Разход">
                    <input aria-label="сума" />
                </Modal>,
            ),
        );
        fireEvent.input(screen.getByLabelText('сума'), { target: { value: '120' } });
        await act(() => new Promise((resolve) => setTimeout(resolve)));
        await letGo();
        expect(await screen.findByText(W.held)).toBeInTheDocument();
        expect(push).not.toHaveBeenCalled();
    });

    it('over something chosen and not typed, which the form reports', async () => {
        answer = opens;
        show();
        const release = holdUnsaved();
        await ask();
        expect(await screen.findByText(W.held)).toBeInTheDocument();
        expect(push).not.toHaveBeenCalled();
        release();
        fireEvent.click(screen.getByRole('button', { name: 'Задачи' }));
        await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    });

    it('once the panel was closed', async () => {
        answer = opens;
        const letGo = holdAnswer();
        const { rerender } = show();
        await ask();
        rerender(page(false));
        await letGo();
        rerender(page());
        expect(await screen.findByText(W.held)).toBeInTheDocument();
        expect(push).not.toHaveBeenCalled();
    });

    it.each([
        ['something is not saved', true],
        ['the panel was closed', false],
    ])('for an attached document when %s', async (_name, open) => {
        const letGo = holdAnswer();
        global.fetch = jest.fn(async () => {
            await until;
            return { ok: true, status: 200, json: async () => ({ kind: 'document', opens: ['invoice', 'document'] }) };
        }) as unknown as typeof fetch;
        const { rerender } = show();
        if (open) await typedOnPage();
        const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
        fireEvent.change(picker, { target: { files: [new File(['x'], 'dogovor.pdf', { type: 'application/pdf' })] } });
        await waitFor(() => expect(global.fetch).toHaveBeenCalled());
        if (!open) rerender(page(false));
        await letGo();
        rerender(page());
        expect(await screen.findByText(W.attachment.ask)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: W.attachment.forms.document })).toBeInTheDocument();
        expect(push).not.toHaveBeenCalled();
    });
});

it('takes a table to its own page, and shows it to no AI', async () => {
    global.fetch = jest.fn() as unknown as typeof fetch;
    show();
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [new File(['Дата;Сума'], 'разходи.csv', { type: 'text/csv' })] } });
    await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/t\/[^/]+\/tables$/)));
    expect(global.fetch).not.toHaveBeenCalled();
});

it('shows an invoice under a long conversation, and marks the line that was opened', async () => {
    // Chrome answers with a promise, which an effect must not hand to React.
    const scrolled = jest.fn(function (this: Element) {
        return Promise.resolve();
    });
    Element.prototype.scrollIntoView = scrolled as unknown as Element['scrollIntoView'];
    global.fetch = jest.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () =>
            url.endsWith('/file-kind')
                ? { kind: 'invoice', opens: ['invoice', 'document'] }
                : { lines: [{ category: 'FUEL', amount: 12.5, description: 'Дизел' }], warnings: [{ code: 'INVOICE_LINES_UNREADABLE' }] },
    })) as unknown as typeof fetch;
    show();
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [new File(['x'], 'f.pdf', { type: 'application/pdf' })] } });
    // Asked before it is kept, once: the same form is not offered beside the question.
    expect(await screen.findByText(W.attachment.keepInvoice)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: W.attachment.forms.invoice })).toBeNull();
    expect(screen.queryByRole('button', { name: /Дизел/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: W.attachment.keepInvoiceYes }));
    const line = await screen.findByRole('button', { name: /Дизел/ });
    expect(scrolled.mock.contexts).toContain(screen.getByTestId('assistant-attachment'));
    expect(screen.getByText(W.attachment.linesLeftOut)).toBeInTheDocument();
    expect(screen.queryByText(W.attachment.opened)).toBeNull();
    fireEvent.click(line);
    expect(await screen.findByText(W.attachment.opened)).toBeInTheDocument();
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
});

it('lets the page go once its form was saved', async () => {
    answer = [{ type: 'answer', text: 'Отварям.', open: target('now') }, DONE];
    show();
    // The form reports itself, so what was typed in it is not noted a second time.
    const release = holdUnsaved();
    await typedOnPage();
    release();
    await ask();
    await waitFor(() => expect(push).toHaveBeenCalled());
});

it('says that a prepared form was opened before', async () => {
    answer = [
        {
            type: 'answer',
            text: 'Готово.',
            proposals: [{ id: 'p1', kind: 'page_form', draft: { form: 'variety', web: '/planning/varieties', name: 'Авеню' } }],
        },
        DONE,
    ];
    show();
    await ask();
    expect(await screen.findByRole('button', { name: W.openForm })).toBeInTheDocument();
    expect(screen.queryByText(W.openedBefore)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: W.openForm }));
    expect(await screen.findByText(W.openedBefore)).toBeInTheDocument();
});

describe('a question that was not taken', () => {
    const refuse = (code: string, status: number, message: string, wait?: number) => {
        until = Promise.reject(new ApiClientError(message, code, status, undefined, undefined, wait));
        until.catch(() => undefined);
    };

    it.each([
        ['too many', 'RATE_LIMITED', 429, 'Too many requests', 125, 'Too many requests in a short time. Try again in 3 min.'],
        ['a fault', 'INTERNAL', 500, 'Internal server error', undefined, W.failed.refused],
        // The server has this sentence in the reader's language.
        ['a reason of its own', 'AI_BUDGET_EXCEEDED', 403, 'Лимитът е достигнат.', undefined, 'Лимитът е достигнат.'],
    ])('%s: is said plainly, and is back in its field', async (_name, code, status, message, wait, shown) => {
        refuse(code, status, message, wait);
        show();
        await ask('Дълъг въпрос');
        expect(await screen.findByText(shown)).toBeInTheDocument();
        expect(screen.getByLabelText(W.question)).toHaveValue('Дълъг въпрос');
    });

    it('signed out: with the way back in, to this page', async () => {
        refuse('UNAUTHORIZED', 401, 'Unauthorized');
        show();
        await ask();
        expect(await screen.findByRole('link', { name: W.refused.signIn })).toHaveAttribute(
            'href',
            '/login?next=%2Ft%2Facme%2Fjournal',
        );
    });
});

it('sends one question while the person is agreeing, and keeps what they write meanwhile', async () => {
    let agree: (yes: boolean) => void = () => {};
    ensure.mockImplementation(() => new Promise((resolve) => (agree = resolve)));
    show();
    const field = screen.getByLabelText(W.question);
    fireEvent.change(field, { target: { value: 'Първи' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.change(field, { target: { value: 'Първи и втори' } });
    await act(async () => agree(true));
    await waitFor(() => expect(asked).toHaveBeenCalled());
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(asked.mock.calls[0][1]).toMatchObject({ question: 'Първи' });
    expect(field).toHaveValue('Първи и втори');
});

it('stops an answer, and says so', async () => {
    const letGo = holdAnswer();
    show();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await ask();
    // «Спри» stands where «Попитай» was: a double click on that must not stop it.
    fireEvent.click(await screen.findByRole('button', { name: W.stop }));
    expect(screen.queryByText(W.failed.stopped)).toBeNull();
    now.mockReturnValue(1_001_000);
    fireEvent.click(screen.getByRole('button', { name: W.stop }));
    now.mockRestore();
    expect(await screen.findByText(W.failed.stopped)).toBeInTheDocument();
    await letGo();
    expect(screen.queryByText('три')).toBeNull();
    expect(screen.getByRole('button', { name: W.send })).toBeInTheDocument();
});

it('has the conversation again after a page outside the farm', async () => {
    const { unmount } = show();
    await ask();
    await screen.findByText('три');
    unmount();
    show();
    expect(screen.getByText('три')).toBeInTheDocument();
    await ask('А утре?');
    expect(asked.mock.calls.at(-1)?.[1]).toMatchObject({ conversationId: 'c1' });
});

it('on a small screen stays until the page has come, and goes with «Назад»', async () => {
    setViewport('mobile');
    let come = () => {};
    push.mockImplementationOnce(() => new Promise<void>((resolve) => (come = resolve)));
    answer = [{ type: 'answer', text: 'Отварям.', open: target('now') }, DONE];
    const { rerender } = show();
    await ask();
    expect(await screen.findByText(W.opening)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => come());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    pathname = '/t/acme/inventory';
    rerender(page());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
});

it('the second press of a double click does not answer the question', async () => {
    answer = [{ type: 'answer', text: 'Ето.', open: target('tap') }, DONE];
    show();
    await typedOnPage();
    await ask();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fireEvent.click(await screen.findByRole('button', { name: 'Задачи' }));
    const question = await screen.findByRole('dialog');
    const cancel = within(question).getByRole('button', { name: messages.common.cancel });
    fireEvent.click(cancel);
    expect(screen.queryByRole('dialog')).not.toBeNull();
    now.mockReturnValue(1_001_000);
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    now.mockRestore();
    expect(push).not.toHaveBeenCalled();
});

it('gives the focus back, and makes room for itself only while it is there', () => {
    const { rerender } = render(<button id="assistant-toggle">Агрент</button>);
    rerender(<><button id="assistant-toggle">Агрент</button>{page()}</>);
    const dock = () => document.documentElement.style.getPropertyValue('--assistant-dock');
    expect(dock()).toBe('360px');
    fireEvent.click(screen.getByRole('button', { name: W.close }));
    expect(onClose).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Агрент' })).toHaveFocus();
    rerender(<><button id="assistant-toggle">Агрент</button>{page(false)}</>);
    expect(dock()).toBe('');
});

it('says that the answer is ready, and does not read its signs aloud', async () => {
    show();
    await ask();
    await screen.findByText('три');
    expect(screen.getAllByRole('status').map((one) => one.textContent)).toContain(W.answered);
});

it('the answers offered are buttons until the next question, and a tap asks with them (#4123)', async () => {
    answer = [{ type: 'answer', text: 'В коя фенофаза?', replies: ['Братене (BBCH 21–29)', 'Без фенофаза'] }, DONE];
    show();
    await ask('Пръсках Север');
    answer = [{ type: 'answer', text: 'Готово.' }, DONE];
    fireEvent.click(await screen.findByRole('button', { name: 'Братене (BBCH 21–29)' }));
    await screen.findByText('Готово.');
    expect(asked.mock.calls.at(-1)?.[1]).toMatchObject({ question: 'Братене (BBCH 21–29)' });
    expect(screen.queryByTestId('assistant-replies')).toBeNull();
});
