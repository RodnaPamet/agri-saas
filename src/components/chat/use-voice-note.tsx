'use client';

/**
 * One voice note recorded on the website, before it is sent (#3857): the
 * microphone button, the recording with its clock, and the finished note to
 * listen to, throw away or send. `usePhotoAttach` is its pair, and the sending
 * is the caller's here too, with a refusal reported through `fail`.
 *
 * Nothing is recorded before the press, the microphone is let go the moment the
 * recording ends, and what is listened to is the very file that will be sent.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { IconAction } from '@/components/ui/icon-action';
import { MicrophoneFill, Xmark } from '@/components/ui/icons/nucleo';
import { VOICE_NOTE_MAX_MS, VOICE_WAV_MIME, VOICE_WAV_RATE, voiceWavDurationMs, writeVoiceWav } from '@/lib/channels/voice-note-wav';

const canRecord = () =>
    typeof MediaRecorder !== 'undefined' && typeof OfflineAudioContext !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
const neverChanges = () => () => undefined;

const MAX_SECONDS = VOICE_NOTE_MAX_MS / 1000;
/** «0:07». */
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** The browser's recording as the one file that is sent. */
async function asVoiceWav(recording: Blob): Promise<Uint8Array<ArrayBuffer>> {
    // The context's rate is the rate the decoded sound comes out at.
    const decoded = await new OfflineAudioContext(1, 1, VOICE_WAV_RATE).decodeAudioData(await recording.arrayBuffer());
    const mono = new Float32Array(decoded.length);
    for (let c = 0; c < decoded.numberOfChannels; c++) {
        const channel = decoded.getChannelData(c);
        for (let i = 0; i < mono.length; i++) mono[i] += channel[i] / decoded.numberOfChannels;
    }
    return writeVoiceWav(mono);
}

type Step =
    | { readonly kind: 'idle' }
    /** The browser is asking for the microphone, or the recording is being read. */
    | { readonly kind: 'waiting' }
    | { readonly kind: 'recording'; readonly seconds: number }
    | { readonly kind: 'ready'; readonly file: File; readonly url: string; readonly durationMs: number; readonly full: boolean };
const IDLE: Step = { kind: 'idle' };

export function useVoiceNote({ sending, open }: {
    /** While true the note can be neither recorded again nor removed. */
    sending: boolean;
    /** The composer is on the screen. When it goes, the recording goes too. */
    open: boolean;
}) {
    const t = useTranslations('chat');
    // Known only in the browser, so the server's page has no button to differ on.
    const offered = React.useSyncExternalStore(neverChanges, canRecord, () => false);
    const [step, setStep] = React.useState<Step>(IDLE);
    const [problem, setProblem] = React.useState<string | null>(null);
    /** Moves with every start and cancel, so what a cancelled one brings back is dropped. */
    const round = React.useRef(0);
    const recorder = React.useRef<MediaRecorder | null>(null);
    const tick = React.useRef<ReturnType<typeof setInterval> | undefined>(undefined);
    const done = React.useRef<HTMLButtonElement>(null);
    const player = React.useRef<HTMLAudioElement>(null);
    const microphone = React.useRef<HTMLButtonElement>(null);
    /** Thrown away by hand, or failed: the microphone's button has the focus again. */
    const refocus = React.useRef(false);

    const letGo = React.useCallback(() => {
        clearInterval(tick.current);
        recorder.current?.stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
    }, []);
    const clear = React.useCallback(() => {
        round.current += 1;
        letGo();
        setStep(IDLE);
        setProblem(null);
    }, [letGo]);
    React.useEffect(() => (open ? clear : undefined), [open, clear]);

    const url = step.kind === 'ready' ? step.url : null;
    React.useEffect(() => (url ? () => URL.revokeObjectURL(url) : undefined), [url]);
    // Each step takes away the button that was pressed, so the focus goes on by
    // hand, but never out of the text somebody is writing meanwhile.
    React.useEffect(() => {
        if (document.activeElement instanceof HTMLTextAreaElement) {
            // They are where they want to be.
        } else if (step.kind === 'recording') done.current?.focus();
        else if (step.kind === 'ready') player.current?.focus();
        else if (step.kind === 'idle' && refocus.current) microphone.current?.focus();
        refocus.current = false;
    }, [step.kind]);
    const discard = () => {
        refocus.current = true;
        clear();
    };

    /** «Готово», or two minutes. */
    const finish = () => {
        clearInterval(tick.current);
        if (recorder.current?.state === 'recording') recorder.current.stop();
    };
    const start = async () => {
        clear();
        const mine = round.current;
        const failed = (sentence: string) => {
            if (mine !== round.current) return;
            letGo();
            refocus.current = true;
            setStep(IDLE);
            setProblem(sentence);
        };
        setStep({ kind: 'waiting' });
        let stream: MediaStream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
            });
        } catch (error) {
            const name = error instanceof Error ? error.name : '';
            failed(t(name === 'NotAllowedError' ? 'voiceDenied' : name === 'NotFoundError' ? 'voiceNoMicrophone' : 'voiceFailed'));
            return;
        }
        // Left while the browser was asking.
        if (mine !== round.current) {
            stream.getTracks().forEach((track) => track.stop());
            return;
        }
        try {
            const pieces: Blob[] = [];
            // In whatever the browser records by itself: it reads that back best.
            const making = new MediaRecorder(stream);
            recorder.current = making;
            making.ondataavailable = (event) => void pieces.push(event.data);
            // Pressed, out of time, or the microphone was unplugged: the same end.
            making.onstop = async () => {
                if (mine !== round.current) return;
                letGo();
                setStep({ kind: 'waiting' });
                try {
                    const bytes = await asVoiceWav(new Blob(pieces));
                    const durationMs = voiceWavDurationMs(bytes);
                    if (durationMs === null) throw new Error('nothing was recorded');
                    if (mine !== round.current) return;
                    const file = new File([bytes], 'voice-note.wav', { type: VOICE_WAV_MIME });
                    setStep({ kind: 'ready', file, url: URL.createObjectURL(file), durationMs, full: durationMs >= VOICE_NOTE_MAX_MS });
                } catch {
                    failed(t('voiceFailed'));
                }
            };
            making.start();
        } catch {
            stream.getTracks().forEach((track) => track.stop());
            failed(t('voiceFailed'));
            return;
        }
        // From the clock on the wall: a timer in a tab behind another runs late.
        const from = Date.now();
        setStep({ kind: 'recording', seconds: 0 });
        tick.current = setInterval(() => {
            const seconds = Math.floor((Date.now() - from) / 1000);
            if (seconds >= MAX_SECONDS) finish();
            else setStep({ kind: 'recording', seconds });
        }, 250);
    };

    const refusal = problem ? <p role="alert" className="text-sm text-content-error">{problem}</p> : null;
    return {
        file: step.kind === 'ready' ? step.file : null,
        durationMs: step.kind === 'ready' ? step.durationMs : null,
        /** There is something here a photo cannot stand beside, or be lost by leaving. */
        active: step.kind !== 'idle',
        /** Not to be sent yet. */
        busy: step.kind === 'waiting' || step.kind === 'recording',
        clear,
        /** Say why the note was not sent, or null before trying again. */
        fail: setProblem,
        button: (disabled: boolean) => offered ? (
            <IconAction
                ref={microphone}
                icon={<MicrophoneFill />}
                label={t('recordVoice')}
                variant="ghost"
                disabled={disabled || sending || step.kind !== 'idle'}
                onClick={() => void start()}
            />
        ) : null,
        preview: (
            <>
                {refusal}
                {step.kind === 'waiting' ? (
                    // The browser's question can go unanswered for ever, so there is a way out.
                    <div className="flex flex-wrap items-center gap-tight">
                        <p role="status" className="flex-1 text-sm text-content-muted">{t('voiceWaiting')}</p>
                        <Button type="button" variant="ghost" onClick={discard} text={t('voiceCancel')} />
                    </div>
                ) : null}
                {step.kind === 'recording' ? (
                    <div className="flex flex-wrap items-center gap-tight">
                        <span aria-hidden="true" className="size-3 rounded-full bg-content-error" />
                        {/* The clock is not in the live words, or it would be read out every second. */}
                        <p className="flex-1 text-sm">
                            <span role="status">{t('voiceRecording')}</span>{' '}
                            <span className="tabular-nums text-content-muted">{clock(step.seconds)} / {clock(MAX_SECONDS)}</span>
                        </p>
                        <Button type="button" variant="ghost" onClick={discard} text={t('voiceCancel')} />
                        <Button ref={done} type="button" variant="primary" onClick={finish} text={t('voiceDone')} />
                    </div>
                ) : null}
                {step.kind === 'ready' ? (
                    <div className="flex flex-wrap items-center gap-tight">
                        {step.full ? (
                            <p role="status" className="w-full text-xs text-content-muted">{t('voiceFull', { minutes: MAX_SECONDS / 60 })}</p>
                        ) : null}
                        <audio ref={player} tabIndex={0} controls src={step.url} aria-label={t('voiceListen')} className="block w-full max-w-xs" />
                        {sending ? (
                            <p role="status" className="text-xs text-content-muted">{t('photoSending')}</p>
                        ) : (
                            <IconAction icon={<Xmark />} label={t('removeVoice')} variant="ghost" onClick={discard} />
                        )}
                    </div>
                ) : null}
            </>
        ),
    };
}
