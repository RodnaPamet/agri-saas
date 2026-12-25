/**
 * The assistant's panel on the web (#3903): the button that opens it, the
 * question, the consent asked before it, and everything an answer must show.
 *
 * On a phone it is a sheet, on a desktop it stands beside the page, so all of
 * it runs on both. The answer is written on the wire by the server's own
 * `sseFormat`, piece by piece, as the test decides.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let mockPathname = '/t/acme/inventory';
jest.mock('next/navigation', () => ({
    usePathname: () => mockPathname,
    useSearchParams: () => new URLSearchParams('status=LOW'),
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}));

import { sseFormat, type AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import { AI_CONSENT_TEXT_VERSION, AI_CONSENT_URL } from '@/components/ai/ai-consent';
import { AssistantLauncher } from '@/components/assistant/AssistantLauncher';
import { AssistantMount } from '@/components/assistant/AssistantMount';
import { setAssistantOpen } from '@/components/assistant/panel-state';
import { startNewConversation } from '@/components/assistant/store';
import { TooltipProvider } from '@/components/ui/tooltip';
import { forgetAiConsentThisPage } from '@/lib/ai/ai-consent-memo';

import { restoreViewport, setViewport } from './viewport';

const OWNER = { userId: 'u1', tenantSlug: 'acme' };
const DONE: AssistantStreamEvent = { type: 'done', truncatedAny: false, partialAny: false };

// ── The server ──────────────────────────────────────────────────────

let agreed: boolean;
let extraData: boolean;
/** The check of the consent waits for this. */
let consentKnown: Promise<void>;
let consentChecks: number;
/** What the server says to a question. The default is an answer to come. */
let reply: () => unknown;
let asked: Array<{ body: Record<string, unknown>; signal: AbortSignal }>;
let piece: (chunk: { done: boolean; value?: Uint8Array }) => void;

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
    return {
        ok: status < 400,
        status,
        headers: new Headers({ 'content-type': 'application/json', ...headers }),
        json: async () => body,
        text: async () => JSON.stringify(body),
    };
}

/** An answer whose pieces come from `say`. */
function anAnswer() {
    const waiting: Array<{ done: boolean; value?: Uint8Array }> = [];
    let wanted: ((chunk: { done: boolean; value?: Uint8Array }) => void) | null = null;
    piece = (chunk) => {
        if (wanted) wanted(chunk);
        else waiting.push(chunk);
        wanted = null;
    };
    const read = () => {
        const ready = waiting.shift();
        return ready ? Promise.resolve(ready) : new Promise((resolve) => (wanted = resolve));
    };
    return { ok: true, status: 200, headers: new Headers(), body: { getReader: () => ({ read }) } };
}

async function say(...events: AssistantStreamEvent[]) {
    await act(async () => {
        piece({ done: false, value: new TextEncoder().encode(events.map(sseFormat).join('')) });
    });
}

const consentState = () => ({
    required: !agreed,
    consentedAt: null,
    currentVersion: AI_CONSENT_TEXT_VERSION,
    consentedVersion: null,
    provider: 'Provider',
    extraData: { enabled: extraData, turnedOnAt: null },
});

const realFetch = global.fetch;
// Loaded here so that no test waits for it to compile.
beforeAll(() => import('@/components/assistant/AssistantPanel'));
beforeEach(() => {
    agreed = true;
    extraData = true;
    consentKnown = Promise.resolve();
    consentChecks = 0;
    mockPathname = '/t/acme/inventory';
    asked = [];
    reply = anAnswer;
    global.fetch = (async (url: string, init: RequestInit) => {
        if (url === AI_CONSENT_URL) {
            consentChecks++;
            await consentKnown;
            return json(200, consentState());
        }
        if (url !== '/api/t/acme/assistant/stream') throw new Error(`Not expected: ${url}`);
        asked.push({ body: JSON.parse(String(init.body)), signal: init.signal as AbortSignal });
        return reply();
    }) as unknown as typeof fetch;
});
afterEach(async () => {
    await act(async () => {
        setAssistantOpen(false);
        startNewConversation(OWNER);
        // A sheet that went gives the focus back a moment later, and that must
        // not reach the next test's button.
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
    forgetAiConsentThisPage();
    global.fetch = realFetch;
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
const launcher = () => document.getElementById('assistant-launcher') as HTMLElement;
const box = () => screen.getByRole('textbox', { name: 'Question for the assistant' }) as HTMLTextAreaElement;

async function openPanel() {
    const view = render(app());
    fireEvent.click(launcher());
    await screen.findByRole('textbox', { name: 'Question for the assistant' });
    /** The person goes to another page. */
    return (pathname: string) => {
        mockPathname = pathname;
        view.rerender(app());
    };
}

/** Long enough after a question for the press on Stop to be meant. */
function pressStop() {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 1000);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
}

async function ask(question: string) {
    const before = asked.length;
    fireEvent.change(box(), { target: { value: question } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await waitFor(() => expect(asked).toHaveLength(before + 1));
}

describe.each(['mobile', 'desktop'] as const)('the assistant on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('opens as a sheet on a phone and beside the page on a desktop, and gives the focus back', async () => {
        await openPanel();
        expect(launcher()).toHaveAttribute('aria-expanded', 'true');
        await waitFor(() => expect(box()).toHaveFocus());
        expect(document.getElementById('ai-extra-data-invitation')).toBeNull();
        const beside = screen.queryByRole('complementary', { name: 'Assistant' });
        const sheet = screen.queryByRole('dialog', { name: 'Assistant' });
        if (viewport === 'desktop') {
            expect(beside).toBeInTheDocument();
            expect(sheet).not.toBeInTheDocument();
        } else {
            expect(sheet).toBeInTheDocument();
            expect(beside).not.toBeInTheDocument();
        }

        fireEvent.change(box(), { target: { value: 'Half a quest' } });
        fireEvent.click(document.getElementById('assistant-close') as HTMLElement);
        await waitFor(() => expect(launcher()).toHaveFocus());
        // What was typed is still there the next time.
        fireEvent.click(launcher());
        await waitFor(() => expect(box()).toHaveValue('Half a quest'));
    });

    it('sends the question with the page, writes the answer as it comes, and says once that it is ready', async () => {
        await openPanel();
        await ask('How much urea?');
        expect(asked[0].body).toMatchObject({
            question: 'How much urea?',
            pageContext: { route: '/t/[tenantSlug]/inventory', filters: { status: 'LOW' } },
        });
        expect(box()).toHaveValue('');
        expect(screen.getByText('How much urea?')).toBeInTheDocument();
        expect(screen.getByText('Answering…')).toBeInTheDocument();

        await say({ type: 'answer_delta', seq: 0, text: 'You have <b>900</b>' });
        // Plain text: what the model writes never becomes markup.
        expect(screen.getByText('You have <b>900</b>')).toBeInTheDocument();
        expect(screen.queryByText('The answer is ready.')).not.toBeInTheDocument();

        await say({ type: 'answer', text: 'You have 900 kg.', links: [] }, DONE);
        expect(screen.getByText('You have 900 kg.')).toBeInTheDocument();
        expect(screen.queryByText('Answering…')).not.toBeInTheDocument();
        expect(screen.getByText('The answer is ready.')).toHaveAttribute('role', 'status');
    });

    it('sends nothing without consent, and keeps the question', async () => {
        agreed = false;
        await openPanel();
        fireEvent.change(box(), { target: { value: 'How much urea?' } });
        fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
        await waitFor(() => expect(document.getElementById('ai-consent-body')).toBeNull());
        expect(asked).toHaveLength(0);
        expect(box()).toHaveValue('How much urea?');
    });

    it('offers the farm data switch to somebody who has it off', async () => {
        extraData = false;
        await openPanel();
        expect(await screen.findByText(/gets only your question/)).toBeInTheDocument();
    });

    it('keeps a promotion apart from the answer, with its safety wording', async () => {
        await openPanel();
        await ask('What about weeds?');
        await say(
            {
                type: 'answer',
                text: 'Spray early.',
                links: [],
                promotions: [
                    {
                        id: 'p1',
                        company: 'Agro Ltd',
                        product: 'Weedaway',
                        details: '10% off',
                        validTo: '2027-01-31',
                        safetyWording: 'Use plant protection products safely.',
                    },
                ],
            },
            DONE,
        );
        const promotions = screen.getByRole('region', { name: 'Supplier promotions' });
        for (const text of [/Agro Ltd/, 'Weedaway', '10% off', /Valid until/, 'Use plant protection products safely.']) {
            expect(within(promotions).getByText(text)).toBeInTheDocument();
        }
        expect(within(promotions).queryByText('Spray early.')).not.toBeInTheDocument();
    });

    it('says what the answer left out, and says it once', async () => {
        const incomplete = /some of your records could not be included/;
        const tooLong = /was too long to use whole/;
        await openPanel();
        await ask('One');
        await say(
            { type: 'answer', text: 'Partly.', links: [] },
            { type: 'done', truncatedAny: true, partialAny: true },
        );
        expect(screen.getByText(incomplete)).toBeInTheDocument();
        expect(screen.getByText(tooLong)).toBeInTheDocument();

        // The server's own notice already says it for the next one.
        fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
        await ask('Two');
        await say(
            { type: 'answer_delta', seq: 0, text: 'Partly.' },
            { type: 'halt', code: 'ASSISTANT_PARTIAL_DATA', message: 'some of your records could not be included' },
            { type: 'done', truncatedAny: false, partialAny: true },
        );
        expect(screen.getAllByText(incomplete)).toHaveLength(1);
        expect(screen.queryByText(tooLong)).not.toBeInTheDocument();
    });

    it('stops an answer, and what comes later is not shown', async () => {
        await openPanel();
        await ask('How much urea?');
        await say({ type: 'answer_delta', seq: 0, text: 'You have' });
        pressStop();
        expect(asked[0].signal.aborted).toBe(true);
        expect(screen.getByText('You stopped the answer.')).toBeInTheDocument();
        await say({ type: 'answer', text: 'You have 900 kg.', links: [] }, DONE);
        expect(screen.getByText('You have')).toBeInTheDocument();
        // Stopped by mistake, it need not be typed again.
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(asked).toHaveLength(2));
        expect(asked[1].body.question).toBe('How much urea?');
    });

    it('a double press on Ask does not stop the answer', async () => {
        await openPanel();
        await ask('How much urea?');
        // The second press lands on the button that took its place.
        fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
        expect(asked[0].signal.aborted).toBe(false);
        expect(screen.getByText('Answering…')).toBeInTheDocument();
    });

    it('shows that it is checking the consent, sends once, and keeps what was typed meanwhile', async () => {
        let known = () => {};
        consentKnown = new Promise((resolve) => (known = resolve));
        await openPanel();
        fireEvent.change(box(), { target: { value: 'How much urea?' } });
        const button = screen.getByRole('button', { name: 'Ask' });
        act(() => button.focus());
        fireEvent.click(button);
        expect(button).toBeDisabled();
        const checks = consentChecks;
        fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
        expect(consentChecks).toBe(checks);
        fireEvent.change(box(), { target: { value: 'How much urea? And diesel?' } });
        await act(async () => known());
        await waitFor(() => expect(asked).toHaveLength(1));
        expect(asked[0].body.question).toBe('How much urea?');
        expect(box()).toHaveValue('How much urea? And diesel?');
        // On a phone the focus would bring the keyboard up over the answer.
        expect(document.activeElement === box()).toBe(viewport === 'desktop');
    });

    it('says a refusal in the page\'s language, and never in the server\'s own English', async () => {
        reply = () => json(500, { error: { code: 'INTERNAL', message: 'An unexpected internal server error occurred' } });
        await openPanel();
        await ask('One');
        expect(await screen.findByText('The assistant could not answer. Try again.')).toBeInTheDocument();
        expect(screen.queryByText(/unexpected internal/)).not.toBeInTheDocument();

        // The middleware's refusals are never translated by the server.
        reply = () => json(403, { error: { code: 'AGE_CONFIRMATION_REQUIRED', message: 'Age confirmation required' } });
        await ask('Two');
        expect(await screen.findByText('Confirm first that you are 18 or over.')).toBeInTheDocument();
        expect(screen.queryByText('Age confirmation required')).not.toBeInTheDocument();
    });

    it('announces a refusal, which has no answer to be ready', async () => {
        await openPanel();
        await ask('How much urea?');
        await say({ type: 'refusal', code: 'ASSISTANT_OUT_OF_SCOPE', message: 'Not about the farm.' }, DONE);
        const always = document.querySelector('p[role="status"].sr-only');
        expect(always).toHaveTextContent('Not about the farm.');
    });

    it('asks again from the page the question was asked from', async () => {
        reply = () => json(500, {});
        mockPathname = '/t/acme/parcels/parcelA';
        const goTo = await openPanel();
        await ask('What was sprayed here?');
        await screen.findByRole('button', { name: 'Try again' });
        goTo('/t/acme/parcels/parcelB');
        // On a phone the sheet is closed by then.
        if (viewport === 'mobile') fireEvent.click(launcher());
        reply = anAnswer;
        fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(asked).toHaveLength(2));
        expect(asked[1].body).toEqual(asked[0].body);
        expect(asked[1].body.pageContext).toMatchObject({ selectedIds: ['parcelA'] });
    });

    it('stays beside another page on a desktop, and leaves with the page on a phone', async () => {
        const goTo = await openPanel();
        goTo('/t/acme/journal');
        await waitFor(() => expect(launcher()).toHaveAttribute('aria-expanded', String(viewport === 'desktop')));
    });

    it('tells what is pinned to the right edge how far to move, only while it is docked', async () => {
        const dock = () => document.documentElement.style.getPropertyValue('--assistant-dock');
        await openPanel();
        expect(dock()).toBe(viewport === 'desktop' ? '380px' : '');
        fireEvent.click(document.getElementById('assistant-close') as HTMLElement);
        await waitFor(() => expect(dock()).toBe(''));
    });

    it('says how long to wait, and asks the same again', async () => {
        reply = () => json(429, { error: { code: 'RATE_LIMITED', message: 'Slow down' } }, { 'Retry-After': '23' });
        await openPanel();
        await ask('How much urea?');
        expect(await screen.findByText(/Try again in 23 sec/)).toBeInTheDocument();
        reply = anAnswer;
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(asked).toHaveLength(2));
        expect(asked[1].body.question).toBe('How much urea?');
    });

    it('takes somebody signed out back to this page, and does not offer to repeat', async () => {
        reply = () => json(401, { error: 'unauthorized' });
        await openPanel();
        await ask('How much urea?');
        expect(await screen.findByRole('link', { name: 'Sign in again' })).toHaveAttribute(
            'href',
            '/login?next=%2Ft%2Facme%2Finventory%3Fstatus%3DLOW',
        );
        expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    });
});

it('has no button where there is no panel', () => {
    render(<AssistantLauncher />);
    expect(launcher()).toBeNull();
});

it('leaves the focus on the page when it was open before the page came up', async () => {
    setViewport('desktop');
    act(() => setAssistantOpen(true));
    render(app());
    await screen.findByRole('textbox', { name: 'Question for the assistant' });
    expect(document.body).toHaveFocus();
});
