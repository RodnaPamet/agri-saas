/**
 * The assistant on the website (#3903).
 *
 * What a careless change breaks: a question sent before the person agreed to
 * the AI features, a page opened over fields they had filled, a form that opens
 * empty, and an advert without the wording the law asks for beside it.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';

const push = jest.fn();
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push }),
    usePathname: () => '/t/acme/journal',
}));
const ensure = jest.fn();
jest.mock('@/components/ai/ai-consent', () => ({ useAiConsentGate: () => ({ ensure, dialog: null }) }));
const asked = jest.fn();
let answer: AssistantStreamEvent[] = [];
jest.mock('@/components/assistant/ask', () => ({
    askAssistant: async function* (...args: unknown[]) {
        asked(...args);
        yield* answer;
    },
}));

import { AssistantPanel } from '@/components/assistant/AssistantPanel';
import { TooltipProvider } from '@/components/ui/tooltip';
import { FORM_START_KEY } from '@/lib/assistant/form-start';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const W = messages.assistantPanel;
const DONE: AssistantStreamEvent = { type: 'done', truncatedAny: false, partialAny: false };
const onClose = jest.fn();

function show() {
    window.history.replaceState(null, '', '/t/acme/journal');
    return render(
        <NextIntlClientProvider locale="en" messages={messages}>
            <TooltipProvider>
                <input aria-label="поле на страницата" />
                <AssistantPanel farmSlug="acme" open onClose={onClose} />
            </TooltipProvider>
        </NextIntlClientProvider>,
    );
}

async function ask(question = 'Какво има за днес?') {
    fireEvent.change(screen.getByLabelText(W.question), { target: { value: question } });
    fireEvent.click(screen.getByRole('button', { name: W.send }));
    await waitFor(() => expect(asked).toHaveBeenCalled());
}

beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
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
    fireEvent.input(screen.getByLabelText('поле на страницата'), { target: { value: 'нещо' } });
    await ask();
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
    expect(onClose).toHaveBeenCalled();
});
