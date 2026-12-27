'use client';

/**
 * Speaking to the assistant on the website instead of typing (#3903): one
 * recording at a time, from the microphone's press to the words.
 *
 * Nothing is recorded before the person agreed and pressed, the microphone is
 * let go the moment a recording ends, and the sound is never stored: it lives
 * in this hook until it was read, refused or thrown away. One that could not be
 * sent stays, so nobody has to say it twice for a lost signal.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { Refused } from '@/components/assistant/RefusalNotice';
import { apiGet, readRefusal } from '@/lib/api-client';

/** Under the server's minute, which it measures itself. */
export const DICTATION_SECONDS = 58;

/** What browsers record in, best first. The server reads the sound itself, not this name. */
const TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
const typeHere = () =>
    typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia
        ? undefined
        : TYPES.find((type) => MediaRecorder.isTypeSupported(type));

export type DictationStep =
    | { readonly kind: 'idle' }
    | { readonly kind: 'recording'; readonly seconds: number }
    | { readonly kind: 'working' }
    | {
          readonly kind: 'failed';
          /** Said here, or by the server in `refused`. */
          readonly why: 'denied' | 'none' | 'broken' | 'silent' | 'refused';
          readonly refused: Refused | null;
          /** The recording is still here to be sent. */
          readonly again: boolean;
      };
const IDLE: DictationStep = { kind: 'idle' };
const failed = (why: Extract<DictationStep, { kind: 'failed' }>['why'], again = false, refused: Refused | null = null): DictationStep =>
    ({ kind: 'failed', why, again, refused });

export function useDictation({
    farmSlug,
    active,
    agree,
    onAgreementLost,
    onHeard,
}: {
    farmSlug: string;
    /** The conversation is on the screen. Left, the recording is thrown away. */
    active: boolean;
    /** Both agreements, asked when needed. False: the person did not. */
    agree: () => Promise<boolean>;
    /** The server says there is none: ask again. */
    onAgreementLost: () => void;
    onHeard: (text: string) => void;
}) {
    const url = `/api/t/${farmSlug}/assistant/transcribe`;
    const [offered, setOffered] = useState(false);
    const [step, setStep] = useState<DictationStep>(IDLE);
    /** Moves with every start and cancel, so what a cancelled one brings back is dropped. */
    const round = useRef(0);
    const recorder = useRef<MediaRecorder | null>(null);
    const tick = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
    const sound = useRef<Blob | null>(null);
    const heard = useRef(onHeard);
    useEffect(() => {
        heard.current = onHeard;
    });

    // Asked when the conversation is opened: the farm may have it off. Unknown is no microphone.
    useEffect(() => {
        if (!active || typeHere() === undefined) return;
        let live = true;
        apiGet<{ available: boolean }>(url)
            .then((is) => live && setOffered(is.available))
            .catch(() => live && setOffered(false));
        return () => void (live = false);
    }, [active, url]);

    const letGo = useCallback(() => {
        clearInterval(tick.current);
        recorder.current?.stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
    }, []);

    const cancel = useCallback(() => {
        round.current += 1;
        letGo();
        sound.current = null;
        setStep(IDLE);
    }, [letGo]);
    useEffect(() => {
        if (active) return cancel;
        return undefined;
    }, [active, cancel]);

    const send = useCallback(async () => {
        const said = sound.current;
        if (said === null) return;
        const mine = (round.current += 1);
        const over = (next: DictationStep) => {
            if (mine !== round.current) return;
            if (next.kind !== 'failed' || !next.again) sound.current = null;
            setStep(next);
        };
        setStep({ kind: 'working' });
        // Twice at most: an agreement taken back meanwhile is asked for again,
        // and the recording goes as soon as it is given.
        for (let askedAgain = false; ; askedAgain = true) {
            let res: Response;
            try {
                res = await fetch(url, { method: 'POST', headers: { 'content-type': said.type }, body: said });
            } catch {
                return over(failed('broken', true));
            }
            if (res.ok) {
                const answer = (await res.json().catch(() => null)) as { text?: string; heard?: boolean } | null;
                const text = answer?.heard ? (answer.text?.trim() ?? '') : '';
                if (mine !== round.current) return;
                over(text === '' ? failed('silent') : IDLE);
                if (text !== '') heard.current(text);
                return;
            }
            const refused = await readRefusal(res);
            if (mine !== round.current) return;
            if (refused.code !== 'VOICE_CONSENT_REQUIRED') {
                // Not the recording's fault: the signal, or the service.
                return over(failed('refused', refused.status >= 500 || refused.status === 429, refused));
            }
            onAgreementLost();
            if (askedAgain || !(await agree().catch(() => false))) return over(failed('refused', true, refused));
            if (mine !== round.current) return;
        }
    }, [url, agree, onAgreementLost]);

    const speak = useCallback(async () => {
        const mine = (round.current += 1);
        const type = typeHere();
        if (type === undefined) return;
        setStep(IDLE);
        try {
            if (!(await agree())) return;
        } catch {
            if (mine === round.current) setStep(failed('broken'));
            return;
        }
        let stream: MediaStream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        } catch (error) {
            const name = error instanceof Error ? error.name : '';
            if (mine === round.current) setStep(failed(name === 'NotAllowedError' ? 'denied' : name === 'NotFoundError' ? 'none' : 'broken'));
            return;
        }
        // Left while the browser was asking.
        if (mine !== round.current) return stream.getTracks().forEach((track) => track.stop());

        const pieces: Blob[] = [];
        const making = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 32_000 });
        recorder.current = making;
        making.ondataavailable = (event) => void pieces.push(event.data);
        making.onstop = () => {
            letGo();
            if (mine !== round.current) return;
            sound.current = new Blob(pieces, { type });
            if (sound.current.size === 0) setStep(failed('broken'));
            else void send();
        };
        making.start();
        let seconds = 0;
        setStep({ kind: 'recording', seconds });
        tick.current = setInterval(() => {
            seconds += 1;
            if (seconds >= DICTATION_SECONDS) making.stop();
            else setStep({ kind: 'recording', seconds });
        }, 1000);
    }, [agree, letGo, send]);

    /** «Готово». */
    const finish = useCallback(() => {
        if (recorder.current?.state === 'recording') recorder.current.stop();
    }, []);

    return { offered, step, speak, finish, cancel, again: send };
}
