'use client';

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { apiGet, apiPost } from '@/lib/api-client';

/**
 * The one-time AI consent screen (App Store 5.1.2(i); owner ruling
 * 2026-12-21: ASK ONCE before first AI use).
 *
 * The screen is how a person ANSWERS; the server is the gate. Every AI route
 * refuses `403 AI_CONSENT_REQUIRED` until `User.aiConsentAt` is set for the
 * current version, so a surface that forgot to call `ensure()` would show a
 * refusal rather than send data. Calling it first is what makes the refusal
 * a question instead of an error.
 *
 * Usage: `const { ensure, dialog } = useAiConsentGate();` — render `dialog`,
 * and `if (!(await ensure())) return;` before the AI request. `ensure()`
 * resolves `true` at once when the person already agreed, `true` after they
 * press «Съгласен съм», and `false` on «Не сега» or a closed screen, in which
 * case the caller simply does nothing.
 */

export interface AiConsentStateView {
    consentedAt: string | null;
    version: string | null;
    currentVersion: string;
    provider: string;
    required: boolean;
}

export const AI_CONSENT_URL = '/api/account/ai-consent';

/** Known-agreed in this page's lifetime, so a second feature does not re-fetch. */
let agreedThisPage = false;

/**
 * Forget the in-page memo. Called after a WITHDRAWAL, so the next AI feature
 * on the same page asks again instead of trusting a stale "agreed" (the
 * server would refuse it anyway, but the person would see an error where the
 * question belongs). Also the test seam.
 */
export function forgetAiConsentThisPage(): void {
    agreedThisPage = false;
}

export function useAiConsentGate(): { ensure: () => Promise<boolean>; dialog: ReactNode } {
    const [state, setState] = useState<AiConsentStateView | null>(null);
    const resolver = useRef<((agreed: boolean) => void) | null>(null);

    const settle = useCallback((agreed: boolean) => {
        resolver.current?.(agreed);
        resolver.current = null;
        setState(null);
    }, []);

    const ensure = useCallback(async (): Promise<boolean> => {
        if (agreedThisPage) return true;
        let current: AiConsentStateView;
        try {
            current = await apiGet<AiConsentStateView>(AI_CONSENT_URL);
        } catch {
            // Unknown state: let the request go; the SERVER refuses it if the
            // person has not agreed, so failing open here sends nothing.
            return true;
        }
        if (!current.required) {
            agreedThisPage = true;
            return true;
        }
        return new Promise<boolean>((resolve) => {
            resolver.current = resolve;
            setState(current);
        });
    }, []);

    const dialog = state ? (
        <AiConsentDialog
            state={state}
            onAgreed={() => {
                agreedThisPage = true;
                settle(true);
            }}
            onDismiss={() => settle(false)}
        />
    ) : null;

    return { ensure, dialog };
}

export function AiConsentDialog({
    state,
    onAgreed,
    onDismiss,
}: {
    state: AiConsentStateView;
    onAgreed: () => void;
    onDismiss: () => void;
}) {
    const t = useTranslations('aiConsent.dialog');
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);
    const provider = state.provider;

    async function agree() {
        setSaving(true);
        setFailed(false);
        try {
            await apiPost(AI_CONSENT_URL, { agree: true, version: state.currentVersion });
            onAgreed();
        } catch {
            setFailed(true);
        } finally {
            setSaving(false);
        }
    }

    return (
        <Modal
            showModal
            setShowModal={(o) => {
                const next = typeof o === 'function' ? o(true) : o;
                if (!next && !saving) onDismiss();
            }}
        >
            <Modal.Header title={t('title')} />
            <Modal.Body>
                <div className="space-y-default text-sm" id="ai-consent-body">
                    <p>{t('intro', { provider })}</p>
                    <div className="space-y-1">
                        <p className="font-medium">{t('sentTitle')}</p>
                        <p className="text-content-muted">{t('sentBody')}</p>
                    </div>
                    <p className="text-content-muted">{t('training', { provider })}</p>
                    <p className="text-content-muted">{t('withdraw')}</p>
                    <a href="/privacy" target="_blank" rel="noopener" className="text-xs underline">
                        {t('privacyLink')}
                    </a>
                    {failed && (
                        <p role="alert" className="text-content-error" id="ai-consent-error">
                            {t('failed')}
                        </p>
                    )}
                </div>
            </Modal.Body>
            <Modal.Footer>
                <Modal.Actions>
                    <Button
                        type="button"
                        variant="ghost"
                        onClick={onDismiss}
                        disabled={saving}
                        id="ai-consent-not-now"
                    >
                        {t('notNow')}
                    </Button>
                    <Button
                        type="button"
                        variant="primary"
                        onClick={() => void agree()}
                        loading={saving}
                        id="ai-consent-agree"
                    >
                        {t('agree')}
                    </Button>
                </Modal.Actions>
            </Modal.Footer>
        </Modal>
    );
}
