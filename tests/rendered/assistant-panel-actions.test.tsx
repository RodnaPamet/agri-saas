/**
 * What an answer of the assistant opens and downloads (#3903). The addresses
 * themselves are in `tests/unit/assistant/open-target.test.ts`.
 *
 * On a phone and on a desktop: on the first a page opened closes the sheet, on
 * the second it changes beside the panel.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { use, useEffect, useState } from 'react';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
    usePathname: () => '/t/acme/journal',
    useSearchParams: () => new URLSearchParams(),
    useRouter: () => ({ push: mockPush }),
}));

import { sseFormat, type AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import { AI_CONSENT_TEXT_VERSION, AI_CONSENT_URL } from '@/components/ai/ai-consent';
import { AssistantLauncher } from '@/components/assistant/AssistantLauncher';
import { AssistantMount } from '@/components/assistant/AssistantMount';
import { setAssistantOpen } from '@/components/assistant/panel-state';
import { setDraft, startNewConversation } from '@/components/assistant/store';
import { TooltipProvider } from '@/components/ui/tooltip';
import { holdUnsaved } from '@/lib/unsaved/registry';

import { restoreViewport, setViewport } from './viewport';

type Answer = Extract<AssistantStreamEvent, { type: 'answer' }>;
type Screen = NonNullable<Answer['open']>;

const OWNER = { userId: 'u1', tenantSlug: 'acme' };
const DONE: AssistantStreamEvent = { type: 'done', truncatedAny: false, partialAny: false };

const overdue = (mode: Screen['mode']): Screen => ({
    key: 'tasks.open',
    label: 'Tasks: overdue',
    params: { due: 'overdue' },
    web: '/farm-tasks?due=overdue',
    mode,
});

// ── The server ──────────────────────────────────────────────────────

/** What each question is answered with, and when the last of it comes. */
let events: AssistantStreamEvent[];
let until: Promise<void>;
let documents: Array<{ url: string; method: string; body?: unknown }>;
let documentReply: () => Promise<Response>;
let saved: string[];

const realFetch = global.fetch;
const { createObjectURL, revokeObjectURL } = URL;
beforeAll(() => import('@/components/assistant/AssistantPanel'));
beforeEach(() => {
    mockPush.mockReset();
    events = [];
    until = Promise.resolve();
    documents = [];
    saved = [];
    URL.createObjectURL = () => 'blob:made';
    URL.revokeObjectURL = () => undefined;
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        saved.push(this.download);
    });
    global.fetch = (async (url: string, init: RequestInit = {}) => {
        if (url === AI_CONSENT_URL) {
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/json' }),
                json: async () => ({
                    required: false,
                    consentedAt: null,
                    currentVersion: AI_CONSENT_TEXT_VERSION,
                    consentedVersion: null,
                    provider: 'Provider',
                    extraData: { enabled: true, turnedOnAt: null },
                }),
            };
        }
        if (url !== '/api/t/acme/assistant/stream') {
            documents.push({
                url,
                method: init.method ?? 'GET',
                ...(init.body ? { body: JSON.parse(String(init.body)) } : {}),
            });
            return documentReply();
        }
        const chunks = [new TextEncoder().encode(events.map(sseFormat).join(''))];
        const read = async () => {
            await until;
            const value = chunks.shift();
            return { done: value === undefined, value };
        };
        return { ok: true, status: 200, headers: new Headers(), body: { getReader: () => ({ read }) } };
    }) as unknown as typeof fetch;
});
afterEach(async () => {
    await act(async () => {
        setAssistantOpen(false);
        setDraft(OWNER, '');
        startNewConversation(OWNER);
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
    global.fetch = realFetch;
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    jest.restoreAllMocks();
    restoreViewport();
});

// ── The person ──────────────────────────────────────────────────────

const app = () => (
    <TooltipProvider>
        <AssistantLauncher />
        <AssistantMount {...OWNER} />
    </TooltipProvider>
);
/** The rest of the page: a form that says nothing of itself. */
function InlineForm() {
    const [price, setPrice] = useState('12');
    return <input aria-label="Price" value={price} onChange={(event) => setPrice(event.target.value)} />;
}
/** Long enough after the last press not to be the second half of it. */
const later = () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 1000);
};
const launcher = () => document.getElementById('assistant-launcher') as HTMLElement;
const isOpen = () => launcher().getAttribute('aria-expanded') === 'true';
const box = () => screen.getByRole('textbox', { name: 'Question for the assistant' });

/** Ask, and be answered with this. */
async function ask(answer: Partial<Answer>, ...after: AssistantStreamEvent[]) {
    events = [{ type: 'answer', text: 'Here it is.', ...answer }, ...after, DONE];
    if (!isOpen()) fireEvent.click(launcher());
    fireEvent.change(await screen.findByRole('textbox', { name: 'Question for the assistant' }), {
        target: { value: 'Open it' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
}
const answered = async () => {
    await screen.findByText('The answer is ready.');
};

describe.each(['mobile', 'desktop'] as const)('what an answer opens, on %s', (viewport) => {
    /** After a page opened: the sheet is gone, or the panel is still there. */
    const pageIsInView = () => waitFor(() => expect(isOpen()).toBe(viewport === 'desktop'));

    beforeEach(() => {
        setViewport(viewport);
    });

    it('opens the one screen asked for by itself, once, and says so', async () => {
        const view = render(app());
        await ask({ open: overdue('now') });
        await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
        expect(mockPush).toHaveBeenCalledWith('/t/acme/farm-tasks?due=overdue');
        await pageIsInView();
        const said = await screen.findByText('The page is open.');
        // The sheet hides the rest of the page from a screen reader, but never this.
        expect(said).toHaveAttribute('aria-live', 'polite');
        expect(said.closest('[role="dialog"], aside')).toBeNull();
        if (viewport === 'desktop') expect(box()).toHaveFocus();

        // Drawn again, and gone and come back, as after `/account`.
        view.rerender(app());
        view.unmount();
        render(app());
        if (!isOpen()) fireEvent.click(launcher());
        // The way there is still in the answer.
        fireEvent.click(await screen.findByRole('button', { name: 'Tasks: overdue' }));
        expect(mockPush).toHaveBeenCalledTimes(2);
    });

    it('waits for a press when something is unsaved, asks first, and staying loses nothing', async () => {
        const release = holdUnsaved();
        try {
            render(app());
            await ask({ open: overdue('now') });
            await answered();
            expect(mockPush).not.toHaveBeenCalled();
            // Its text says that the page opens, so this says that it did not.
            expect(screen.getByText(/may have unsaved changes/)).toHaveAttribute('role', 'status');

            fireEvent.change(box(), { target: { value: 'And the paid' } });
            const button = screen.getByRole('button', { name: 'Tasks: overdue' });
            fireEvent.click(button);
            const stay = await screen.findByRole('button', { name: 'Stay here' });
            expect(stay).toHaveFocus();
            // The second half of a double press answers nothing.
            fireEvent.click(stay);
            fireEvent.click(screen.getByRole('button', { name: 'Open without saving' }));
            fireEvent.keyDown(stay, { key: 'Escape' });
            expect(mockPush).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Stay here' })).toBeInTheDocument();
            later();
            fireEvent.click(screen.getByRole('button', { name: 'Stay here' }));
            await waitFor(() => expect(screen.queryByRole('button', { name: 'Stay here' })).not.toBeInTheDocument());
            expect(mockPush).not.toHaveBeenCalled();
            expect(isOpen()).toBe(true);
            expect(button).toHaveFocus();
            expect(box()).toHaveValue('And the paid');

            fireEvent.click(button);
            const goOn = await screen.findByRole('button', { name: 'Open without saving' });
            later();
            fireEvent.click(goOn);
            expect(mockPush).toHaveBeenCalledWith('/t/acme/farm-tasks?due=overdue');
            await pageIsInView();
            expect(screen.queryByText(/may have unsaved changes/)).not.toBeInTheDocument();
        } finally {
            release();
        }
    });

    it('does not leave text typed into a form that says nothing of itself', async () => {
        render(
            <>
                <InlineForm />
                {app()}
            </>,
        );
        const price = screen.getByRole('textbox', { name: 'Price' });
        price.focus();
        fireEvent.change(price, { target: { value: '340' } });
        await ask({ open: overdue('now') });
        await answered();
        expect(mockPush).not.toHaveBeenCalled();
        expect(screen.getByText(/may have unsaved changes/)).toBeInTheDocument();

        // Put back as it was, there is nothing to lose.
        fireEvent.change(price, { target: { value: '12' } });
        await ask({ open: overdue('now') });
        await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    });

    it('says that the page is open when it is, and until then that it is opening', async () => {
        let arrive = () => {};
        const loaded = new Promise<void>((resolve) => (arrive = resolve));
        // As the router does it: the old page stays while the new one loads.
        function Page() {
            const [to, setTo] = useState<Promise<void>>();
            useEffect(() => {
                mockPush.mockImplementation(() => setTo(loaded));
            }, []);
            if (to) use(to);
            return <p>{to ? 'The tasks' : 'The diary'}</p>;
        }
        render(
            <>
                <Page />
                {app()}
            </>,
        );
        await ask({ open: overdue('now') });
        expect(await screen.findByText('Opening…')).toHaveAttribute('role', 'status');
        expect(screen.getByText('The diary')).toBeInTheDocument();
        expect(screen.queryByText('The page is open.')).not.toBeInTheDocument();
        expect(isOpen()).toBe(true);

        await act(async () => arrive());
        expect(await screen.findByText('The tasks')).toBeInTheDocument();
        expect(screen.getByText('The page is open.')).toBeInTheDocument();
        expect(screen.queryByText('Opening…')).not.toBeInTheDocument();
        await pageIsInView();
    });

    it('does not take its own half-typed question for unsaved work, and keeps it', async () => {
        let finish = () => {};
        until = new Promise((resolve) => (finish = resolve));
        const view = render(app());
        await ask({ open: overdue('now') });
        await screen.findByText('Answering…');
        fireEvent.change(box(), { target: { value: 'And the pa' } });
        await act(async () => finish());
        await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));

        // Even when the page opened has no panel, and it was gone for a while.
        view.unmount();
        render(app());
        if (!isOpen()) fireEvent.click(launcher());
        expect(await screen.findByRole('textbox', { name: 'Question for the assistant' })).toHaveValue('And the pa');
    });

    it.each(['closed', 'stopped', 'new conversation'])('opens nothing by itself when %s', async (how) => {
        let finish = () => {};
        until = new Promise((resolve) => (finish = resolve));
        render(app());
        await ask({ open: overdue('now') });
        await screen.findByText('Answering…');
        if (how === 'closed') fireEvent.click(document.getElementById('assistant-close') as HTMLElement);
        if (how === 'new conversation') fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
        if (how === 'stopped') {
            later();
            fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
        }
        await act(async () => finish());
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(mockPush).not.toHaveBeenCalled();
        if (how === 'closed') {
            fireEvent.click(launcher());
            expect(await screen.findByRole('button', { name: 'Tasks: overdue' })).toBeInTheDocument();
            expect(mockPush).not.toHaveBeenCalled();
        }
    });

    it('leaves a notice on the screen to be read, and opens nothing over it', async () => {
        render(app());
        await ask({ open: overdue('now') }, { type: 'halt', code: 'ASSISTANT_PARTIAL_DATA', message: 'Not everything was read.' });
        await answered();
        expect(screen.getByText('Not everything was read.')).toBeInTheDocument();
        expect(screen.getByText(/so that you can read the note first/)).toHaveAttribute('role', 'status');
        expect(mockPush).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Tasks: overdue' })).toBeInTheDocument();
    });

    it('offers several, opens none by itself, and shows nothing for a bad address', async () => {
        render(app());
        await ask({
            choices: [
                overdue('tap'),
                // Even if the server ever said so.
                { ...overdue('now'), label: 'Security', web: '/account/security', outsideFarm: true },
                { ...overdue('now'), label: 'Elsewhere', web: '/t/other/journal', outsideFarm: true },
            ],
            links: [
                { route: '/journal/abc', label: 'Spraying, 3 June' },
                { route: '//evil.example', label: 'Evil' },
            ],
        });
        await answered();
        expect(mockPush).not.toHaveBeenCalled();
        expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();
        expect(screen.queryByText('Evil')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Tasks: overdue' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Spraying, 3 June' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Security' }));
        expect(mockPush.mock.calls).toEqual([['/account/security']]);
        await pageIsInView();
    });

    it('does not open an address that is not a page, even one to open at once', async () => {
        render(app());
        await ask({ open: { ...overdue('now'), web: '/\\evil.example' } });
        await answered();
        expect(mockPush).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: 'Tasks: overdue' })).not.toBeInTheDocument();
    });

    const campaign = { kind: 'farm-campaign', label: 'Diary 2026-2027', campaign: '2026-2027' } as const;
    const refusal = (status: number, body: unknown) => async () =>
        ({ ok: false, status, headers: new Headers(), json: async () => body }) as unknown as Response;
    const aPdf = {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Disposition': 'attachment; filename="diary.pdf"' }),
        blob: async () => new Blob(['%PDF']),
    } as unknown as Response;

    it('downloads a document on a press, and shows that it is working', async () => {
        let made = (_: Response) => {};
        documentReply = () => new Promise((resolve) => (made = resolve));
        render(app());
        await ask({ document: campaign });
        await answered();
        expect(documents).toEqual([]);

        const button = screen.getByRole('button', { name: 'Diary 2026-2027' });
        button.focus();
        fireEvent.click(button);
        // A browser takes the focus off a `disabled` button; jsdom does not.
        expect(button).toHaveAttribute('aria-disabled', 'true');
        expect(button).toBeEnabled();
        expect(button).toHaveFocus();
        fireEvent.click(button);
        expect(screen.getByText(/Preparing the document/)).toHaveAttribute('role', 'status');
        await act(async () => made(aPdf));
        await waitFor(() => expect(saved).toEqual(['diary.pdf']));
        expect(button).toHaveAttribute('aria-disabled', 'false');
        expect(button).toHaveFocus();
        expect(screen.queryByText(/Preparing the document/)).not.toBeInTheDocument();
        expect(isOpen()).toBe(true);
        expect(documents).toEqual([{ url: '/api/t/acme/reports/campaign-diary?campaign=2026-2027', method: 'POST' }]);
    });

    it('still knows of a document after the panel was closed: that it is coming, and that it did not', async () => {
        let answer = (_: Response) => {};
        documentReply = () => new Promise((resolve) => (answer = resolve));
        render(app());
        await ask({ document: campaign });
        await answered();
        const reopen = async () => {
            fireEvent.click(document.getElementById('assistant-close') as HTMLElement);
            await waitFor(() => expect(screen.queryByText('Here it is.')).not.toBeInTheDocument());
            fireEvent.click(launcher());
            return screen.findByRole('button', { name: 'Diary 2026-2027' });
        };
        fireEvent.click(screen.getByRole('button', { name: 'Diary 2026-2027' }));

        fireEvent.click(await reopen());
        expect(screen.getByText(/Preparing the document/)).toBeInTheDocument();
        expect(documents).toHaveLength(1);

        fireEvent.click(document.getElementById('assistant-close') as HTMLElement);
        await waitFor(() => expect(screen.queryByText('Here it is.')).not.toBeInTheDocument());
        await act(async () =>
            answer(
                await refusal(404, {
                    error: { code: 'REGISTER_EMPTY_FOR_PERIOD', message: 'Nothing was recorded for this period.' },
                })(),
            ),
        );
        fireEvent.click(launcher());
        expect(await screen.findByText('Nothing was recorded for this period.')).toBeInTheDocument();
    });

    it.each([
        [
            { kind: 'block-register', label: 'Block', locationId: 'loc1', from: '2026-01-01', to: '2026-06-30' },
            {
                url: '/api/t/acme/locations/loc1/farm-record',
                method: 'POST',
                body: { from: '2026-01-01', to: '2026-06-30' },
            },
        ],
        [
            { kind: 'treatment', label: 'Block', treatmentGroupId: 'tg1' },
            { url: '/api/t/acme/journal/treatments/tg1/farm-record', method: 'GET' },
        ],
    ] as const)('asks the route of %o', async (document, request) => {
        documentReply = async () => aPdf;
        render(app());
        await ask({ document });
        await answered();
        fireEvent.click(screen.getByRole('button', { name: 'Block' }));
        await waitFor(() => expect(saved).toHaveLength(1));
        expect(documents).toEqual([request]);
    });

    it.each([
        [
            'an empty period',
            refusal(404, { error: { code: 'REGISTER_EMPTY_FOR_PERIOD', message: 'Nothing was recorded for this period.' } }),
            'Nothing was recorded for this period.',
            'status',
        ],
        [
            'no right to it',
            refusal(403, { error: { code: 'ROLE_PERMISSION_WITHHELD', message: 'Your role has no right to this.' } }),
            'Your role has no right to this.',
            'alert',
        ],
        [
            'the server\'s own English',
            refusal(500, { error: { code: 'INTERNAL', message: 'An unexpected internal server error occurred' } }),
            'The diary could not be downloaded.',
            'alert',
        ],
        ['no session', refusal(401, { error: 'unauthorized' }), 'You are signed out.', 'alert'],
        [
            'no connection',
            async () => {
                throw new TypeError('Failed to fetch');
            },
            'There is no connection. The document was not downloaded.',
            'alert',
        ],
    ])('says what is wrong: %s', async (_what, says, text, role) => {
        documentReply = says as typeof documentReply;
        render(app());
        await ask({ document: campaign });
        await answered();
        fireEvent.click(screen.getByRole('button', { name: 'Diary 2026-2027' }));
        const words = await screen.findByText(new RegExp(text.replace(/\./g, '\\.')));
        expect(words.closest('[role]')).toHaveAttribute('role', role);
        expect(saved).toEqual([]);
        expect(screen.getByRole('button', { name: 'Diary 2026-2027' })).toHaveAttribute('aria-disabled', 'false');
    });
});
