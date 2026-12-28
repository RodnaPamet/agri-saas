'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { HintCard, sendPhotoHint, type PhotoHintView } from '@/components/ag/photo-hint-dialog';
import { useAiConsentGate } from '@/components/ai/ai-consent';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { NucleoPhoto, Plus } from '@/components/ui/icons/nucleo';
import { Heading } from '@/components/ui/typography';
import { readAsDataUrl } from '@/lib/image/read-as-data-url';
import { discardSharedPhoto, readSharedPhoto } from '@/lib/pwa/share-stash';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';

import { DiaryDestination } from './DiaryDestination';

/**
 * The client half of the share landing (P11.5). Reads the photo the service
 * worker stashed, shows it, and lets the person choose what becomes of it. It
 * goes nowhere on its own: a hint spends the farm's AI budget, the diary is a
 * compliance register, and the person may have shared to the wrong app.
 *
 * The stash is DISCARDED once the photo has been handed on, or the person
 * cancels, so a photo leaves the device's Agrent storage as soon as it has
 * done its job.
 */
type Phase =
    | { kind: 'reading' }
    | { kind: 'none' }
    | { kind: 'ready'; file: File; previewUrl: string | null }
    /** The consent check is out; the photo has not left, so «cancel» still works. */
    | { kind: 'asking'; file: File; previewUrl: string | null }
    | { kind: 'sending'; file: File; previewUrl: string | null }
    | { kind: 'shown'; hint: PhotoHintView; previewUrl: string | null }
    | { kind: 'error'; file: File; previewUrl: string | null; message: string };

export function ShareClient({
    tenantSlug,
    photoHint,
    diary,
    arrival,
}: {
    tenantSlug: string;
    photoHint: { available: boolean } | null;
    /** May this person record in this farm's diary? */
    diary: boolean;
    arrival: 'empty' | 'failed' | 'lost' | 'unsupported' | null;
}) {
    const t = useTranslations('pwa.share');
    const router = useRouter();
    const apiUrl = useTenantApiUrl();
    const href = useTenantHref();
    const [phase, setPhase] = useState<Phase>({ kind: 'reading' });
    // The one run under way, from the tap to the answer. A ref, not the phase:
    // two taps in one frame both read the old phase.
    const underWay = useRef<object | null>(null);

    useEffect(() => {
        let cancelled = false;
        void readSharedPhoto().then(async (shared) => {
            if (cancelled) return;
            if (!shared) {
                setPhase({ kind: 'none' });
                return;
            }
            // Without a preview the photo can still be sent.
            const previewUrl = await readAsDataUrl(shared.file).catch(() => null);
            if (!cancelled) setPhase({ kind: 'ready', file: shared.file, previewUrl });
        });
        return () => {
            cancelled = true;
            underWay.current = null; // left the page: an unsent photo does not go
        };
    }, []);

    const [diaryOpen, setDiaryOpen] = useState(false);
    const [recorded, setRecorded] = useState(false);
    const onRecorded = useCallback(() => {
        setRecorded(true);
        void discardSharedPhoto();
    }, []);

    const hintUsable = photoHint !== null && photoHint.available;
    // The photo goes to the AI provider: ask the one-time consent first.
    const { ensure, dialog } = useAiConsentGate();

    async function askHint() {
        if (phase.kind !== 'ready' && phase.kind !== 'error') return;
        // Busy BEFORE the consent check, which may wait on the network: a
        // second tap meanwhile would send, and pay for, the photo twice.
        if (underWay.current) return;
        const mine = {};
        underWay.current = mine;
        const before = phase;
        const { file, previewUrl } = phase;
        setPhase({ kind: 'asking', file, previewUrl });
        const agreed = await ensure();
        if (underWay.current !== mine) return; // cancelled while waiting
        if (!agreed) {
            underWay.current = null;
            setPhase(before);
            return;
        }
        setPhase({ kind: 'sending', file, previewUrl });
        const outcome = await sendPhotoHint(tenantSlug, apiUrl('/photo-hint'), file);
        underWay.current = null;
        if (outcome.kind === 'shown') {
            await discardSharedPhoto();
            setPhase({ kind: 'shown', hint: outcome.hint, previewUrl });
        } else {
            setPhase({ kind: 'error', file, previewUrl, message: outcome.message ?? t('error') });
        }
    }

    async function cancel() {
        underWay.current = null;
        await discardSharedPhoto();
        router.push(href('/dashboard'));
    }

    const busy = phase.kind === 'asking' || phase.kind === 'sending';

    if (phase.kind === 'reading') {
        return (
            <p role="status" className="text-sm text-content-muted" id="share-reading">
                {t('reading')}
            </p>
        );
    }

    if (phase.kind === 'none') {
        const description =
            arrival === 'lost'
                ? t('lost')
                : arrival === 'failed'
                  ? t('failed')
                  : arrival === 'unsupported'
                    ? t('unsupported')
                    : t('nothing');
        return (
            <div id="share-none">
                <EmptyState
                    title={t('nothingTitle')}
                    description={description}
                    primaryAction={{ label: t('toDashboard'), href: href('/dashboard') }}
                />
            </div>
        );
    }

    return (
        <div className="space-y-section animate-fadeIn" id="share-landing">
            {dialog}
            <div className="space-y-tight">
                <PageBreadcrumbs items={[{ label: t('title') }]} />
                <Heading level={1}>{t('title')}</Heading>
            </div>

            {phase.previewUrl && (
                // eslint-disable-next-line @next/next/no-img-element -- the person's own shared photo, read on the device; there is no remote address to optimise.
                <img
                    src={phase.previewUrl}
                    alt={t('previewAlt')}
                    id="share-preview"
                    className="max-h-[40svh] w-auto rounded-lg border border-border-subtle object-contain"
                />
            )}

            {phase.kind === 'shown' ? (
                <div className="space-y-default">
                    <HintCard hint={phase.hint} />
                    <Button variant="secondary" onClick={() => router.push(href('/dashboard'))} id="share-done">
                        {t('done')}
                    </Button>
                </div>
            ) : recorded ? null : hintUsable || diary ? (
                <div className="space-y-section">
                    {hintUsable && (
                        <section className="space-y-tight">
                            <p className="text-sm text-content-muted">{t('hintIntro')}</p>
                            <p className="text-xs text-content-subtle">{t('notStored')}</p>
                            {phase.kind === 'error' && (
                                <p role="alert" className="text-sm text-content-error" id="share-error">
                                    {phase.message}
                                </p>
                            )}
                            <Button
                                variant="secondary"
                                icon={<NucleoPhoto className="size-4" />}
                                onClick={() => void askHint()}
                                loading={busy}
                                disabled={busy}
                                id="share-photo-hint"
                            >
                                {t('askHint')}
                            </Button>
                        </section>
                    )}
                    {diary && (
                        <section className="space-y-tight">
                            <p className="text-sm text-content-muted">{t('diaryIntro')}</p>
                            <Button
                                variant="secondary"
                                icon={<Plus className="size-4" />}
                                onClick={() => setDiaryOpen(true)}
                                disabled={busy}
                                id="share-diary"
                            >
                                {t('toNewEntry')}
                            </Button>
                        </section>
                    )}
                    <Button variant="ghost" onClick={() => void cancel()} id="share-cancel" disabled={phase.kind === 'sending'}>
                        {t('cancel')}
                    </Button>
                </div>
            ) : (
                <div className="space-y-default">
                    <p className="text-sm text-content-muted" id="share-no-destination">
                        {photoHint === null ? t('unusableHere') : t('hintUnavailable')}
                    </p>
                    <Button variant="secondary" onClick={() => void cancel()} id="share-cancel">
                        {t('cancel')}
                    </Button>
                </div>
            )}

            {diary && phase.kind !== 'shown' && (
                <DiaryDestination
                    file={phase.file}
                    previewUrl={phase.previewUrl}
                    open={diaryOpen}
                    setOpen={setDiaryOpen}
                    onRecorded={onRecorded}
                />
            )}
        </div>
    );
}
