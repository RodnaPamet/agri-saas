/**
 * Recording a voice note in a channel on the website (#3857).
 *
 * What a careless change breaks: a microphone opened before the press or left
 * open after it, a recording longer than the phone's two minutes, one sent
 * after it was thrown away, and one lost because the signal was.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';
import { SWRConfig } from 'swr';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
    usePathname: () => '/',
    useSearchParams: () => new URLSearchParams(),
}));
const apiPost = jest.fn();
let joined = true;
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: async (url: string) => {
        if (url.includes('/profile')) return { displayName: 'Иван', published: true };
        if (url.split('?')[0].endsWith('/api/social/channels')) {
            return { channels: [{ id: 'c1', key: 'crop:wheat', nameBg: 'Пшеница', nameEn: 'Wheat', kind: 'CROP', memberCount: 3, slowModeSeconds: 0, joined, banned: false }] };
        }
        return { posts: [], hasMore: false };
    },
    apiPost: (...a: unknown[]) => apiPost(...a),
}));

import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { VOICE_NOTE_MAX_MS, VOICE_WAV_RATE, voiceWavDurationMs } from '@/lib/channels/voice-note-wav';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const W = messages.chat;
const track = { stop: jest.fn() };
const getUserMedia = jest.fn();
/** Seconds of sound the browser reads back out of the recording. */
let decoded: number;
let decode: () => Promise<unknown>;

class Recorder {
    static last: Recorder;
    state = 'inactive';
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    constructor(public stream: MediaStream) {
        Recorder.last = this;
    }
    start() {
        this.state = 'recording';
    }
    stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob(['WEBM']) });
        this.onstop?.();
    }
}
class Decoder {
    constructor(_channels: number, _length: number, public rate: number) {}
    decodeAudioData = () => decode();
}
const sent: { url: string; form: FormData; key: string }[] = [];
let answer: () => unknown;
const json = (body: unknown, status = 201) =>
    ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });

const G = globalThis as unknown as Record<string, unknown>;
const revoked = jest.fn();
beforeEach(() => {
    jest.clearAllMocks();
    joined = true;
    sent.length = 0;
    decoded = 3;
    decode = async () => ({
        length: decoded * VOICE_WAV_RATE,
        numberOfChannels: 2,
        getChannelData: (c: number) => new Float32Array(decoded * VOICE_WAV_RATE).fill(c === 0 ? 0.5 : 0.25),
    });
    answer = () => json({ postId: 'p1' });
    getUserMedia.mockResolvedValue({ getTracks: () => [track] });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    G.MediaRecorder = Recorder;
    G.OfflineAudioContext = Decoder;
    // jsdom's Blob cannot be read back, and it has no blob: addresses.
    Blob.prototype.arrayBuffer ??= async () => new ArrayBuffer(4);
    URL.createObjectURL = () => 'blob:note';
    URL.revokeObjectURL = revoked;
    G.fetch = jest.fn(async (url: string, init: { body: FormData; headers: Record<string, string> }) => {
        sent.push({ url, form: init.body, key: init.headers['Idempotency-Key'] });
        return answer();
    });
    apiPost.mockResolvedValue({ postId: 'p1' });
    setViewport('desktop');
});
afterEach(() => {
    jest.useRealTimers();
    restoreViewport();
    delete G.MediaRecorder;
    delete G.OfflineAudioContext;
});

const mount = async () => {
    const view = render(
        <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
            <TooltipProvider><ChannelFeedClient tenantSlug="acme" channelId="c1" myUserId="me" /></TooltipProvider>
        </SWRConfig>,
    );
    await act(async () => undefined);
    return view;
};
const button = (name: string) => screen.getByRole('button', { name });
const press = async (name: string) => act(async () => void fireEvent.click(button(name)));
const send = () => button(messages.channels.send);
const bytesOf = (file: File) => new Promise<Uint8Array>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(file);
});

it('records after the press, plays it back, and sends that very file with the words', async () => {
    await mount();
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Чуйте' } });
    await press(W.recordVoice);
    expect(screen.getByText(W.voiceRecording)).toBeInTheDocument();
    expect(screen.getByText('0:00 / 2:00')).toBeInTheDocument();
    // Neither half a recording nor a second attachment can go.
    expect(send()).toBeDisabled();
    expect(button(W.addPhoto)).toBeDisabled();

    await press(W.voiceDone);
    expect(track.stop).toHaveBeenCalled();
    expect(await screen.findByLabelText(W.voiceListen)).toHaveAttribute('src', 'blob:note');
    expect(screen.getByLabelText(W.voiceListen)).toHaveFocus();
    expect(sent).toHaveLength(0);

    await press(messages.channels.send);
    expect(sent[0].url).toBe('/api/social/channels/c1/media');
    const { form } = sent[0];
    expect(form.get('photo')).toBeNull();
    expect(form.get('body')).toBe('Чуйте');
    expect(form.get('tenantSlug')).toBe('acme');
    expect(form.get('durationMs')).toBe('3000');
    const file = form.get('voice') as File;
    expect(file.type).toBe('audio/wav');
    expect(voiceWavDurationMs(await bytesOf(file))).toBe(3000);

    await waitFor(() => expect(screen.queryByLabelText(W.voiceListen)).toBeNull());
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(revoked).toHaveBeenCalledWith('blob:note');
});

it('stops by itself at the phone\'s two minutes', async () => {
    decoded = VOICE_NOTE_MAX_MS / 1000 + 1;
    await mount();
    jest.useFakeTimers();
    await press(W.recordVoice);
    act(() => void jest.advanceTimersByTime(VOICE_NOTE_MAX_MS - 1000));
    expect(screen.getByText('1:59 / 2:00')).toBeInTheDocument();
    expect(Recorder.last.state).toBe('recording');
    await act(async () => void jest.advanceTimersByTime(1000));
    expect(Recorder.last.state).toBe('inactive');
    expect(track.stop).toHaveBeenCalled();
    expect(screen.getByLabelText(W.voiceListen)).toBeInTheDocument();
    expect(screen.getByText('The recording stopped: 2 minutes at most.')).toBeInTheDocument();
});

it('a browser\'s question nobody answers does not hold the words being typed', async () => {
    let allow!: (stream: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => (allow = resolve)));
    await mount();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Здравейте' } });
    await press(W.recordVoice);
    expect(send()).toBeDisabled();
    await press(W.voiceCancel);
    expect(send()).toBeEnabled();
    expect(screen.getByRole('textbox')).toHaveValue('Здравейте');
    // Allowed after all: too late, and nothing is recorded.
    await act(async () => allow({ getTracks: () => [track] }));
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(W.voiceRecording)).toBeNull();
});

it('cancelled or removed, nothing is kept and the microphone is off', async () => {
    await mount();
    await press(W.recordVoice);
    await press(W.voiceCancel);
    expect(track.stop).toHaveBeenCalled();
    // The browser finishes the recording afterwards; nobody wants it.
    await act(async () => Recorder.last.stop());
    expect(screen.queryByLabelText(W.voiceListen)).toBeNull();
    expect(button(W.recordVoice)).toHaveFocus();

    await press(W.recordVoice);
    await press(W.voiceDone);
    await press(W.removeVoice);
    expect(button(W.recordVoice)).toHaveFocus();
    expect(screen.queryByLabelText(W.voiceListen)).toBeNull();
    expect(send()).toBeDisabled();
    expect(sent).toHaveLength(0);
});

it('leaving the page lets the microphone go, also while the browser is still asking', async () => {
    let allow!: (stream: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => (allow = resolve)));
    const view = await mount();
    await press(W.recordVoice);
    view.unmount();
    await act(async () => allow({ getTracks: () => [track] }));
    expect(track.stop).toHaveBeenCalledTimes(1);
});

it('a note that did not go stays, and goes again as the same one', async () => {
    answer = () => json({ error: { code: 'RATE_LIMITED', message: 'x' } }, 429);
    await mount();
    await press(W.recordVoice);
    await press(W.voiceDone);
    await press(messages.channels.send);
    expect(await screen.findByRole('alert')).toHaveTextContent(W.voiceTooMany);
    expect(screen.getByLabelText(W.voiceListen)).toBeInTheDocument();

    answer = () => json({ postId: 'p1' });
    await press(messages.channels.send);
    expect(sent).toHaveLength(2);
    expect(sent[1].key).toBe(sent[0].key);
});

it.each([
    ['NotAllowedError', W.voiceDenied],
    ['NotFoundError', W.voiceNoMicrophone],
    ['AbortError', W.voiceFailed],
])('%s is said in words, and can be tried again', async (name, sentence) => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('x'), { name }));
    await mount();
    await press(W.recordVoice);
    expect(screen.getByRole('alert')).toHaveTextContent(sentence);
    expect(button(W.recordVoice)).toHaveFocus();

    // Said once: a text that went through ends it.
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Тогава пиша' } });
    await press(messages.channels.send);
    expect(apiPost).toHaveBeenCalledWith(expect.stringMatching(/\/posts$/), expect.objectContaining({ body: 'Тогава пиша' }), undefined, expect.anything());
    expect(screen.queryByRole('alert')).toBeNull();
});

it('leaves somebody who writes meanwhile in their text', async () => {
    await mount();
    await press(W.recordVoice);
    const box = screen.getByRole('textbox');
    act(() => box.focus());
    await act(async () => Recorder.last.stop());
    expect(await screen.findByLabelText(W.voiceListen)).toBeInTheDocument();
    expect(box).toHaveFocus();

    await press(W.removeVoice);
    await press(W.recordVoice);
    act(() => box.focus());
    decode = () => Promise.reject(new Error('EncodingError'));
    await act(async () => Recorder.last.stop());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(box).toHaveFocus();
});

it('a recording that cannot be read, or has nothing in it, says so', async () => {
    decode = () => Promise.reject(new Error('EncodingError'));
    await mount();
    await press(W.recordVoice);
    await press(W.voiceDone);
    expect(await screen.findByRole('alert')).toHaveTextContent(W.voiceFailed);
    decoded = 0;
    decode = async () => ({ length: 0, numberOfChannels: 1, getChannelData: () => new Float32Array(0) });
    await press(W.recordVoice);
    await press(W.voiceDone);
    expect(await screen.findByRole('alert')).toHaveTextContent(W.voiceFailed);
});

it('no button where the browser cannot record, nor for somebody who may not post', async () => {
    delete G.MediaRecorder;
    const view = await mount();
    expect(screen.queryByRole('button', { name: W.recordVoice })).toBeNull();
    expect(button(W.addPhoto)).toBeInTheDocument();
    view.unmount();
    G.MediaRecorder = Recorder;
    joined = false;
    await mount();
    expect(screen.queryByRole('button', { name: W.recordVoice })).toBeNull();
});
