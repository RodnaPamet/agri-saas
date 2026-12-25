'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { AiSuggestionCard } from './ai-suggestion-card';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Heading } from '@/components/ui/typography';
import { NucleoPhoto, ImageIcon } from '@/components/ui/icons/nucleo';
import { readRefusal, type ApiRefusal } from '@/lib/api-client';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { useAiConsentGate } from '@/components/ai/ai-consent';
import { recordUsageEvent } from '@/lib/telemetry/usage-client';

/**
 * «Предположение на ИИ» — the web entry point for the photo hint (P10.8, OD28).
 *
 * A trigger button plus a modal: take or pick ONE photo, send it, show the
 * hint. The photo never leaves this component except in the one POST — no
 * preview is persisted and nothing is cached (`Cache-Control: no-store`).
 *
 * Imports the response TYPE only, never the reader: the Anthropic SDK is
 * server-only.
 *
 * `available` is resolved on the server. `false` still renders the trigger,
 * and the modal then says plainly that hints are not set up here — the
 * "no vision backend" state is visible rather than a button that fails after
 * the farmer took the photo.
 */
export interface PhotoHintView {
    verdict: 'hint' | 'cannot_tell' | 'not_a_crop';
    observations: string;
    possibleCauses: { name: string; likelihood: 'possible' | 'likely' }[];
    checks: string[];
    reasonIfCannotTell: string | null;
    locale: string;
    withheld: number;
}

export type PhotoHintOutcome =
    | { kind: 'shown'; hint: PhotoHintView }
    /** `message` is the server's localised refusal, or null for "try again". */
    | { kind: 'error'; message: string | null; refused?: ApiRefusal };

/**
 * One photo → one hint, through `POST …/photo-hint`. Shared by this dialog and
 * the share-target landing (P11.5), so a photo arriving from Android's share
 * sheet takes exactly the path a photo taken in the app takes — the same
 * route, the same scan, the same budget and the same two usage events.
 */
export async function sendPhotoHint(
    tenantSlug: string,
    url: string,
    file: File,
): Promise<PhotoHintOutcome> {
    recordUsageEvent(tenantSlug, 'photo_hint_requested');
    const fd = new FormData();
    fd.append('photo', file);
    try {
        const res = await fetch(url, { method: 'POST', body: fd });
        if (!res.ok) {
            // The server localises a coded refusal (budget, unverified
            // farm, not configured) into the reader's language.
            const refused = await readRefusal(res);
            return { kind: 'error', message: refused.message, refused };
        }
        const body = (await res.json().catch(() => null)) as PhotoHintView | null;
        if (!body || !('verdict' in body)) return { kind: 'error', message: null };
        recordUsageEvent(tenantSlug, 'photo_hint_shown');
        return { kind: 'shown', hint: body };
    } catch {
        return { kind: 'error', message: null };
    }
}

type State =
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'shown'; hint: PhotoHintView }
    | { kind: 'error'; message: string };

export function PhotoHintDialog({
    tenantSlug,
    available,
}: {
    tenantSlug: string;
    available: boolean;
}) {
    const t = useTranslations('photoHint');
    const apiUrl = useTenantApiUrl();
    const [open, setOpen] = useState(false);
    const [state, setState] = useState<State>({ kind: 'idle' });
    const cameraRef = useRef<HTMLInputElement>(null);
    const pickerRef = useRef<HTMLInputElement>(null);
    // The photo goes to the AI provider, so the one-time consent screen is
    // asked BEFORE the dialog opens (owner ruling 2026-12-21).
    const { ensure, dialog } = useAiConsentGate();

    // The one photo under way, from the pick to the answer. A ref, not the
    // state: two picks in one frame both read the old state.
    const underWay = useRef<{ sent: boolean } | null>(null);

    const reset = () => setState({ kind: 'idle' });

    function close() {
        setOpen(false);
        // Closed before the photo went out: it does not go. One already sent
        // stays under way, and its answer is there when the dialog reopens.
        if (underWay.current && !underWay.current.sent) {
            underWay.current = null;
            reset();
        }
    }

    async function send(file: File) {
        // Busy BEFORE the consent check, which may wait on the network: a
        // second pick meanwhile would send, and pay for, a second photo.
        if (underWay.current) return;
        const mine = { sent: false };
        underWay.current = mine;
        const before = state;
        setState({ kind: 'loading' });
        // Asked again here: the server may have refused since the dialog
        // opened. After the photo is chosen, because a browser opens the
        // camera only straight from a tap.
        const agreed = await ensure();
        if (underWay.current !== mine) return; // closed while waiting
        if (!agreed) {
            underWay.current = null;
            setState(before);
            return;
        }
        mine.sent = true;
        const outcome = await sendPhotoHint(tenantSlug, apiUrl('/photo-hint'), file);
        underWay.current = null;
        setState(
            outcome.kind === 'shown'
                ? outcome
                : { kind: 'error', message: outcome.message ?? t('error') },
        );
    }

    function onChosen(e: React.ChangeEvent<HTMLInputElement>) {
        const file = e.target.files?.[0];
        // Cleared so choosing the same file twice still fires a change.
        e.target.value = '';
        if (file) void send(file);
    }

    return (
        <>
            <Button
                variant="secondary"
                icon={<NucleoPhoto className="size-4" />}
                onClick={async () => {
                    if (available && !(await ensure())) return;
                    if (!underWay.current) reset();
                    setOpen(true);
                }}
                id="photo-hint-btn"
            >
                {t('trigger')}
            </Button>
            {dialog}
            <Modal
                showModal={open}
                setShowModal={(o) => ((typeof o === 'function' ? o(open) : o) ? setOpen(true) : close())}
            >
                <Modal.Header title={t('title')} />
                <Modal.Body>
                    <div className="space-y-default" id="photo-hint-body">
                        {!available ? (
                            <p className="text-sm text-content-muted" id="photo-hint-unavailable">
                                {t('unavailable')}
                            </p>
                        ) : state.kind === 'shown' ? (
                            <HintCard hint={state.hint} />
                        ) : (
                            <>
                                <p className="text-sm text-content-muted">{t('intro')}</p>
                                <p className="text-xs text-content-subtle">{t('notStored')}</p>
                                {state.kind === 'error' && (
                                    <p role="alert" className="text-sm text-content-error" id="photo-hint-error">
                                        {state.message}
                                    </p>
                                )}
                                {state.kind === 'loading' && (
                                    <p role="status" className="text-sm text-content-muted">
                                        {t('analysing')}
                                    </p>
                                )}
                            </>
                        )}
                        <input
                            ref={cameraRef}
                            type="file"
                            className="hidden"
                            accept="image/jpeg,image/png,image/webp"
                            capture="environment"
                            onChange={onChosen}
                            aria-hidden="true"
                            id="photo-hint-camera"
                        />
                        <input
                            ref={pickerRef}
                            type="file"
                            className="hidden"
                            accept="image/jpeg,image/png,image/webp"
                            onChange={onChosen}
                            aria-hidden="true"
                            id="photo-hint-picker"
                        />
                    </div>
                </Modal.Body>
                <Modal.Footer>
                    <Modal.Actions>
                        <Button variant="ghost" onClick={close}>
                            {t('close')}
                        </Button>
                        {available && state.kind === 'shown' && (
                            <Button variant="primary" onClick={reset} id="photo-hint-another">
                                {t('another')}
                            </Button>
                        )}
                        {available && state.kind !== 'shown' && (
                            <>
                                <Button
                                    variant="secondary"
                                    icon={<ImageIcon className="size-4" />}
                                    onClick={() => pickerRef.current?.click()}
                                    disabled={state.kind === 'loading'}
                                    id="photo-hint-pick"
                                >
                                    {t('pickPhoto')}
                                </Button>
                                <Button
                                    variant="primary"
                                    icon={<NucleoPhoto className="size-4" />}
                                    onClick={() => cameraRef.current?.click()}
                                    loading={state.kind === 'loading'}
                                    disabled={state.kind === 'loading'}
                                    id="photo-hint-take"
                                >
                                    {t('takePhoto')}
                                </Button>
                            </>
                        )}
                    </Modal.Actions>
                </Modal.Footer>
            </Modal>
        </>
    );
}

/** The result. Always under the «Предположение на ИИ» label, whatever the verdict. */
export function HintCard({ hint }: { hint: PhotoHintView }) {
    const t = useTranslations('photoHint');
    return (
        <AiSuggestionCard title={t('label')}>
            <div className="space-y-default" id="photo-hint-result" data-verdict={hint.verdict}>
                {hint.verdict === 'cannot_tell' && <p className="font-medium">{t('cannotTell')}</p>}
                {hint.verdict === 'not_a_crop' && <p className="font-medium">{t('notACrop')}</p>}
                {hint.reasonIfCannotTell && <p>{hint.reasonIfCannotTell}</p>}
                {hint.observations && (
                    <section className="space-y-tight">
                        <Heading level={3}>{t('observationsHeading')}</Heading>
                        <p>{hint.observations}</p>
                    </section>
                )}
                {hint.possibleCauses.length > 0 && (
                    <section className="space-y-tight">
                        <Heading level={3}>{t('causesHeading')}</Heading>
                        <ul className="list-disc pl-5 space-y-tight">
                            {hint.possibleCauses.map((c) => (
                                <li key={c.name}>
                                    {c.name} <span className="text-content-subtle">({t(`likelihood.${c.likelihood}`)})</span>
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                {hint.checks.length > 0 && (
                    <section className="space-y-tight">
                        <Heading level={3}>{t('checksHeading')}</Heading>
                        <ul className="list-disc pl-5 space-y-tight">
                            {hint.checks.map((c) => (
                                <li key={c}>{c}</li>
                            ))}
                        </ul>
                    </section>
                )}
                {hint.withheld > 0 && <p className="text-xs text-content-subtle">{t('withheld')}</p>}
                <p className="text-xs font-medium text-content-default">{t('disclaimer')}</p>
            </div>
        </AiSuggestionCard>
    );
}
