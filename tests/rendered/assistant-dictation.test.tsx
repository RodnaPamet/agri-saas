/**
 * Speaking to the assistant on the website (#3903).
 *
 * What a careless change breaks: a microphone opened before the person agreed,
 * one left open after the recording, a recording sent after it was thrown away,
 * and words that vanish because the signal did.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }), usePathname: () => '/t/acme/journal' }));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantContext: () => ({ permissions: { canWrite: true }, appPermissions: { documents: { upload: true } } }),
    useExactMoneyFormatter: () => String,
}));
const ensure = jest.fn();
jest.mock('@/components/ai/ai-consent', () => ({ useAiConsentGate: () => ({ ensure, dialog: null }) }));
const asked = jest.fn();
jest.mock('@/components/assistant/ask', () => ({
    askAssistant: async function* (_farm: string, question: { question: string }) {
        asked(question.question);
        yield { type: 'answer', text: 'Имате три задачи.' };
        yield { type: 'done', truncatedAny: false, partialAny: false };
    },
}));

import { AssistantPanel } from '@/components/assistant/AssistantPanel';
import { conversations } from '@/components/assistant/kept-conversations';
import { DICTATION_SECONDS } from '@/components/assistant/use-dictation';
import { TooltipProvider } from '@/components/ui/tooltip';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const W = messages.assistantPanel;
const V = W.voice;

let available: boolean;
let consent: { required: boolean };
let transcribe: () => Response | Promise<Response>;
const sent = jest.fn();
/** jsdom has no `Response`. */
const json = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
const refusal = (code: string, status: number) => json({ error: { code, message: 'x' } }, status);

/** One microphone, whose light must go out. */
const track = { stop: jest.fn() };
const getUserMedia = jest.fn();
class Recorder {
    static isTypeSupported = (type: string) => type.startsWith('audio/webm');
    state = 'inactive';
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    constructor(public stream: MediaStream) {}
    start() {
        this.state = 'recording';
    }
    stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob(['SOUND']) });
        this.onstop?.();
    }
}

const page = (open = true) => (
    <NextIntlClientProvider locale="en" messages={messages}>
        <TooltipProvider>
            <AssistantPanel farmSlug="acme" open={open} onClose={jest.fn()} />
        </TooltipProvider>
    </NextIntlClientProvider>
);
const speak = async () => fireEvent.click(await screen.findByRole('button', { name: V.speak }));
const recording = async () => {
    await speak();
    return screen.findByRole('button', { name: V.done });
};

beforeEach(() => {
    jest.clearAllMocks();
    conversations.clear();
    available = true;
    consent = { required: false };
    transcribe = () => json({ text: 'Какво имаме за утре?', heard: true });
    ensure.mockResolvedValue(true);
    getUserMedia.mockResolvedValue({ getTracks: () => [track] });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    (globalThis as { MediaRecorder?: unknown }).MediaRecorder = Recorder;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/voice-consent')) {
            if (init?.method === 'POST') consent = { required: false };
            return json({ consentedAt: null, version: null, currentVersion: '2026-12-27', provider: 'Google', ...consent });
        }
        if (init?.method === 'POST') {
            sent(url, init.body);
            return transcribe();
        }
        return json({ available, reason: null });
    }) as never;
    setViewport('desktop');
});
afterEach(() => {
    jest.useRealTimers();
    restoreViewport();
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
});

it('what was said goes by itself, and the microphone is let go', async () => {
    render(page());
    fireEvent.click(await recording());
    await waitFor(() => expect(asked).toHaveBeenCalledWith('Какво имаме за утре?'));
    expect(sent).toHaveBeenCalledWith('/api/t/acme/assistant/transcribe', expect.any(Blob));
    expect(track.stop).toHaveBeenCalled();
    expect(await screen.findByText('Имате три задачи.')).toBeInTheDocument();
});

it('waits in the field when words were begun by hand', async () => {
    transcribe = () => json({ text: 'за утре', heard: true });
    render(page());
    fireEvent.change(await screen.findByLabelText(W.question), { target: { value: 'Какво имаме' } });
    fireEvent.click(await recording());
    await waitFor(() => expect(screen.getByLabelText(W.question)).toHaveValue('Какво имаме за утре'));
    expect(asked).not.toHaveBeenCalled();
});

it('no microphone before the person agreed, and none when they do not', async () => {
    consent = { required: true };
    render(page());
    await speak();
    expect(await screen.findByText(messages.voiceConsent.recording)).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: messages.aiConsent.dialog.notNow }));
    await act(async () => undefined);
    expect(getUserMedia).not.toHaveBeenCalled();

    await speak();
    fireEvent.click(await screen.findByRole('button', { name: messages.voiceConsent.agree }));
    expect(await screen.findByRole('button', { name: V.done })).toBeInTheDocument();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
});

it('thrown away, and closed with the conversation: nothing is sent', async () => {
    const { rerender } = render(page());
    await recording();
    fireEvent.click(screen.getByRole('button', { name: V.cancel }));
    expect(await screen.findByLabelText(W.question)).toBeInTheDocument();
    await recording();
    rerender(page(false));
    await act(async () => undefined);
    expect(track.stop).toHaveBeenCalledTimes(2);
    expect(sent).not.toHaveBeenCalled();
});

it('ends by itself before the minute the server allows', async () => {
    render(page());
    await screen.findByRole('button', { name: V.speak });
    jest.useFakeTimers();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: V.speak })));
    await act(async () => undefined);
    await act(async () => void jest.advanceTimersByTime(DICTATION_SECONDS * 1000));
    expect(track.stop).toHaveBeenCalled();
    expect(sent).toHaveBeenCalledTimes(1);
});

it('a lost signal keeps the recording, a refused one does not', async () => {
    transcribe = () => Promise.reject(new TypeError('offline'));
    render(page());
    fireEvent.click(await recording());
    const again = await screen.findByRole('button', { name: V.again });
    transcribe = () => json({ text: 'Готово', heard: true });
    fireEvent.click(again);
    await waitFor(() => expect(asked).toHaveBeenCalledWith('Готово'));

    transcribe = () => refusal('VOICE_TOO_LONG', 400);
    fireEvent.click(await recording());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: V.again })).toBeNull();
});

it('an agreement taken back meanwhile is asked for again, and the words are not lost', async () => {
    let first = true;
    transcribe = () => {
        if (!first) return json({ text: 'Готово', heard: true });
        first = false;
        consent = { required: true };
        return refusal('VOICE_CONSENT_REQUIRED', 403);
    };
    render(page());
    fireEvent.click(await recording());
    fireEvent.click(await screen.findByRole('button', { name: messages.voiceConsent.agree }));
    await waitFor(() => expect(asked).toHaveBeenCalledWith('Готово'));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
});

it.each([
    ['NotAllowedError', V.failed.denied],
    ['NotFoundError', V.failed.none],
])('%s is said in words', async (name, words) => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('x'), { name }));
    render(page());
    await speak();
    expect(await screen.findByText(words)).toBeInTheDocument();
});

it('nobody heard is said, and nothing is asked', async () => {
    transcribe = () => json({ text: '', heard: false });
    render(page());
    fireEvent.click(await recording());
    expect(await screen.findByText(V.failed.silent)).toBeInTheDocument();
    expect(asked).not.toHaveBeenCalled();
});

it('is not offered where the farm has it off, or the browser cannot', async () => {
    available = false;
    const { unmount } = render(page());
    await act(async () => undefined);
    expect(screen.queryByRole('button', { name: V.speak })).toBeNull();
    unmount();
    available = true;
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    render(page());
    await act(async () => undefined);
    expect(screen.queryByRole('button', { name: V.speak })).toBeNull();
});
