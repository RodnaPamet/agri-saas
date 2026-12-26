'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { ApiClientError, apiGet, apiPost } from '@/lib/api-client';
import {
    forgetAiConsentThisPage,
    hasAgreedToAiThisPage,
    rememberAiConsentThisPage,
} from '@/lib/ai/ai-consent-memo';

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
 * turn «Функции с ИИ» on and press «Запазване», and `false` on «Не сега» or a
 * closed screen, in which case the caller simply does nothing.
 *
 * Call it on EVERY send, not only when a dialog opens: it costs nothing while
 * the page remembers an agreement, and a refusal by the server clears that
 * memo (`@/lib/ai/ai-consent-memo`), so the next press asks instead of being
 * refused again.
 *
 * TWO switches since 2026-12-22 (owner ruling), both OFF when the screen
 * opens — consent is never pre-ticked. The second, «Асистентът да вижда
 * данните на стопанството», can only be on with the first, and the SERVER
 * enforces it: the assistant route sends the question alone while it is off.
 *
 * ── the version travels WITH the text ──
 *
 * `AI_CONSENT_TEXT_VERSION` is the version of the words in THIS bundle, and it
 * is what a save sends — never the server's `currentVersion`. A page left open
 * across a deploy would otherwise echo the new version over the old words and
 * record agreement to text the person never saw. When the two differ the
 * screen asks for a reload instead of offering to save.
 * `tests/unit/ai-consent-text-version.test.ts` holds it equal to the server's
 * `AI_CONSENT_VERSION`, so a text change and a version bump ship together.
 */

/** The version of the consent WORDS this bundle shows — see above. */
export const AI_CONSENT_TEXT_VERSION = '2026-12-26';

/**
 * The touch target for a consent switch: 14px each side of the 20×36px track,
 * so 48×64px — clear of the 44px floor with room for the track's own border.
 * The label beside it is a `<Label>` for the same control, so a tap on the words
 * toggles it too.
 */
export const CONSENT_SWITCH_TARGET = "after:absolute after:-inset-3.5 after:content-['']";

export interface AiExtraDataStateView {
    enabled: boolean;
    consentedAt: string | null;
    version: string | null;
}

export interface AiConsentStateView {
    consentedAt: string | null;
    version: string | null;
    currentVersion: string;
    provider: string;
    required: boolean;
    extraData: AiExtraDataStateView;
}

export const AI_CONSENT_URL = '/api/account/ai-consent';
export const AI_EXTRA_DATA_URL = '/api/account/ai-consent/extra-data';

export { forgetAiConsentThisPage };

/** Whether a failed save means this page shows older words than the server's. */
export function isStaleConsentText(err: unknown): boolean {
    return err instanceof ApiClientError && err.code === 'AI_CONSENT_VERSION_MISMATCH';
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
        if (hasAgreedToAiThisPage()) return true;
        let current: AiConsentStateView;
        try {
            current = await apiGet<AiConsentStateView>(AI_CONSENT_URL);
        } catch {
            // Unknown state: let the request go; the SERVER refuses it if the
            // person has not agreed, so failing open here sends nothing.
            return true;
        }
        if (!current.required) {
            rememberAiConsentThisPage();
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
                rememberAiConsentThisPage();
                settle(true);
            }}
            onDismiss={() => settle(false)}
        />
    ) : null;

    return { ensure, dialog };
}

/** A switch with its label and the sentence that says what it means. */
function ConsentSwitch({
    id,
    label,
    checked,
    disabled,
    onChange,
    children,
}: {
    id: string;
    label: string;
    checked: boolean;
    disabled?: boolean;
    onChange: (next: boolean) => void;
    children: ReactNode;
}) {
    return (
        <div className="space-y-1">
            <div className="flex items-center justify-between gap-default">
                <Label htmlFor={id} className="font-medium cursor-pointer">
                    {label}
                </Label>
                <Switch
                    id={id}
                    aria-label={label}
                    aria-describedby={`${id}-desc`}
                    checked={checked}
                    disabled={disabled}
                    onCheckedChange={onChange}
                    className={CONSENT_SWITCH_TARGET}
                />
            </div>
            <div className="text-content-muted" id={`${id}-desc`}>
                {children}
            </div>
        </div>
    );
}

export function AiConsentDialog({
    state,
    onAgreed,
    onDismiss,
}: {
    state: AiConsentStateView;
    onAgreed: (next: AiConsentStateView) => void;
    onDismiss: () => void;
}) {
    const t = useTranslations('aiConsent.dialog');
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);
    // The server asks about words this page does not carry: reload, never save.
    const [stale, setStale] = useState(state.currentVersion !== AI_CONSENT_TEXT_VERSION);
    // Both OFF on open, whatever was agreed before: the person turns each on.
    const [ai, setAi] = useState(false);
    const [extra, setExtra] = useState(false);
    const provider = state.provider;

    async function save() {
        setSaving(true);
        setFailed(false);
        try {
            const next = await apiPost<AiConsentStateView>(AI_CONSENT_URL, {
                agree: true,
                version: AI_CONSENT_TEXT_VERSION,
                extraData: extra,
            });
            onAgreed(next);
        } catch (err) {
            if (isStaleConsentText(err)) setStale(true);
            else setFailed(true);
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
                    <ConsentSwitch
                        id="ai-consent-switch-ai"
                        label={t('aiSwitch')}
                        checked={ai}
                        onChange={(on) => {
                            setAi(on);
                            if (!on) setExtra(false);
                        }}
                    >
                        <p>{t('aiLead')}</p>
                        <ul className="list-disc space-y-1 pl-5">
                            <li>{t('sentAssistant')}</li>
                            <li>{t('sentPhotoHint')}</li>
                            <li>{t('sentFile')}</li>
                            <li>{t('sentInvoice')}</li>
                            <li>{t('sentWarning')}</li>
                            <li>{t('sentKnowledge')}</li>
                        </ul>
                    </ConsentSwitch>
                    <ConsentSwitch
                        id="ai-consent-switch-extra"
                        label={t('extraSwitch')}
                        checked={extra}
                        disabled={!ai}
                        onChange={setExtra}
                    >
                        <p>{t('extraBody', { provider })}</p>
                        <p>{t('extraNeedsAi')}</p>
                    </ConsentSwitch>
                    <p className="text-content-muted">{t('training', { provider })}</p>
                    <p className="text-content-muted">{t('change')}</p>
                    <a href="/privacy" target="_blank" rel="noopener" className="text-xs underline">
                        {t('privacyLink')}
                    </a>
                    {failed && (
                        <p role="alert" className="text-content-error" id="ai-consent-error">
                            {t('failed')}
                        </p>
                    )}
                    {stale && (
                        <p role="alert" className="text-content-error" id="ai-consent-stale">
                            {t('reload')}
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
                        onClick={() => void save()}
                        loading={saving}
                        disabled={!ai || stale}
                        id="ai-consent-save"
                    >
                        {t('save')}
                    </Button>
                </Modal.Actions>
            </Modal.Footer>
        </Modal>
    );
}

/**
 * The invitation a surface shows on `AI_EXTRA_DATA_CONSENT_REQUIRED` — the
 * person agreed to AI features but not to «Асистентът да вижда данните на
 * стопанството», and this feature exists to send the farm's data (the field
 * briefing, owner ruling 2026-12-22). It shows the second switch's own words
 * before the person can turn it on, because agreeing needs the words; the
 * provider comes from the consent state, which the refusal's client does not
 * carry.
 */
export function AiExtraDataInvitation({
    lead,
    onEnabled,
}: {
    /** The surface's own sentence, e.g. why the briefing needs it. */
    lead: string;
    onEnabled: () => void | Promise<void>;
}) {
    const t = useTranslations('aiConsent.dialog');
    const tp = useTranslations('aiConsent.prompt');
    const [state, setState] = useState<AiConsentStateView | null>(null);
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);
    const [stale, setStale] = useState(false);
    // A failed READ is its own state: «your answer was not saved» would be
    // false (nothing was asked), and the enable button cannot work without
    // the state it would send. So: a neutral sentence and a retry.
    const [loadFailed, setLoadFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        let live = true;
        apiGet<AiConsentStateView>(AI_CONSENT_URL)
            .then((next) => {
                if (!live) return;
                setLoadFailed(false);
                setState(next);
                if (next.currentVersion !== AI_CONSENT_TEXT_VERSION) setStale(true);
            })
            .catch(() => {
                if (live) setLoadFailed(true);
            });
        return () => {
            live = false;
        };
    }, [attempt]);

    async function enable() {
        setSaving(true);
        setFailed(false);
        try {
            await apiPost<AiConsentStateView>(AI_EXTRA_DATA_URL, { agree: true, version: AI_CONSENT_TEXT_VERSION });
            await onEnabled();
        } catch (err) {
            if (isStaleConsentText(err)) setStale(true);
            else setFailed(true);
        } finally {
            setSaving(false);
        }
    }

    return (
        <div className="space-y-default text-sm" id="ai-extra-data-invitation">
            <p className="text-content-muted">{lead}</p>
            {state && (
                <>
                    <p className="font-medium">{t('extraSwitch')}</p>
                    <p className="text-content-muted" id="ai-extra-data-invitation-body">
                        {t('extraBody', { provider: state.provider })}
                    </p>
                </>
            )}
            {stale && (
                <p role="alert" className="text-content-error" id="ai-extra-data-invitation-stale">
                    {t('reload')}
                </p>
            )}
            {failed && !stale && (
                <p role="alert" className="text-content-error" id="ai-extra-data-invitation-error">
                    {t('failed')}
                </p>
            )}
            {loadFailed && !state ? (
                <>
                    <p role="alert" className="text-content-muted" id="ai-extra-data-invitation-load-failed">
                        {tp('loadFailed')}
                    </p>
                    <Button
                        variant="secondary"
                        id="ai-extra-data-invitation-retry"
                        onClick={() => setAttempt((n) => n + 1)}
                    >
                        {tp('retry')}
                    </Button>
                </>
            ) : (
                <Button
                    variant="secondary"
                    id="ai-extra-data-invitation-enable"
                    onClick={() => void enable()}
                    loading={saving}
                    disabled={!state || stale}
                    aria-describedby="ai-extra-data-invitation-body"
                >
                    {tp('enable')}
                </Button>
            )}
        </div>
    );
}
