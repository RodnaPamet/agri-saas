'use client';

/**
 * The agreement to send a person's VOICE to the speech service, on the website
 * (#3903). The same words as the phone's, asked once and before the first
 * recording. The server is the gate (`assertVoiceConsent`): this is how a person
 * answers it.
 *
 * `VOICE_CONSENT_TEXT_VERSION` is the version of the words in THIS bundle and is
 * what is sent back, never the server's `currentVersion`: a page left open over
 * a deploy would otherwise record agreement to words nobody read.
 * `tests/unit/voice-consent-text-version.test.ts` holds the two together.
 */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { ApiClientError, apiGet, apiPost } from '@/lib/api-client';

export const VOICE_CONSENT_TEXT_VERSION = '2026-12-27';
export const VOICE_CONSENT_URL = '/api/account/voice-consent';

export interface VoiceConsentStateView {
    consentedAt: string | null;
    version: string | null;
    currentVersion: string;
    provider: string;
    required: boolean;
}

/**
 * `ensure()` is true at once when the person has agreed, true after they do,
 * and false on «Не сега». It throws when the answer could not be read: unlike a
 * question, a recording is not begun on a guess.
 */
export function useVoiceConsentGate(): { ensure: () => Promise<boolean>; forget: () => void; dialog: ReactNode } {
    const [asking, setAsking] = useState<VoiceConsentStateView | null>(null);
    const resolver = useRef<((agreed: boolean) => void) | null>(null);
    const given = useRef(false);

    const settle = (agreed: boolean) => {
        given.current = agreed;
        resolver.current?.(agreed);
        resolver.current = null;
        setAsking(null);
    };
    const ensure = useCallback(async () => {
        if (given.current) return true;
        const state = await apiGet<VoiceConsentStateView>(VOICE_CONSENT_URL);
        given.current = !state.required;
        if (given.current) return true;
        return new Promise<boolean>((resolve) => {
            resolver.current = resolve;
            setAsking(state);
        });
    }, []);
    const forget = useCallback(() => void (given.current = false), []);

    return {
        ensure,
        forget,
        dialog: asking && (
            <VoiceConsentDialog currentVersion={asking.currentVersion} onAgreed={() => settle(true)} onDismiss={() => settle(false)} />
        ),
    };
}

export function VoiceConsentDialog({
    currentVersion,
    onAgreed,
    onDismiss,
}: {
    currentVersion: string;
    onAgreed: (next: VoiceConsentStateView) => void;
    onDismiss: () => void;
}) {
    const t = useTranslations('voiceConsent');
    const ai = useTranslations('aiConsent.dialog');
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);
    const [stale, setStale] = useState(currentVersion !== VOICE_CONSENT_TEXT_VERSION);

    async function agree() {
        setSaving(true);
        setFailed(false);
        try {
            onAgreed(await apiPost<VoiceConsentStateView>(VOICE_CONSENT_URL, { agree: true, version: VOICE_CONSENT_TEXT_VERSION }));
        } catch (err) {
            if (err instanceof ApiClientError && err.code === 'VOICE_CONSENT_VERSION_MISMATCH') setStale(true);
            else setFailed(true);
        } finally {
            setSaving(false);
        }
    }

    return (
        <Modal
            showModal
            setShowModal={(next) => {
                if (!(typeof next === 'function' ? next(true) : next) && !saving) onDismiss();
            }}
        >
            <Modal.Header title={t('title')} />
            <Modal.Body>
                <div className="space-y-default text-sm">
                    <p>{t('lead')}</p>
                    <ul className="list-disc space-y-1 pl-5">
                        <li>{t('recording')}</li>
                        <li>{t('names')}</li>
                        <li>{t('answers')}</li>
                        <li>{t('notKept')}</li>
                    </ul>
                    <p className="text-content-muted">{t('change')}</p>
                    <a href="/privacy" target="_blank" rel="noopener" className="text-xs underline">
                        {ai('privacyLink')}
                    </a>
                    {(failed || stale) && (
                        <p role="alert" className="text-content-error">
                            {ai(stale ? 'reload' : 'failed')}
                        </p>
                    )}
                </div>
            </Modal.Body>
            <Modal.Footer>
                <Modal.Actions>
                    <Button type="button" variant="ghost" onClick={onDismiss} disabled={saving} text={ai('notNow')} />
                    <Button type="button" variant="primary" onClick={() => void agree()} loading={saving} disabled={stale} text={t('agree')} />
                </Modal.Actions>
            </Modal.Footer>
        </Modal>
    );
}
