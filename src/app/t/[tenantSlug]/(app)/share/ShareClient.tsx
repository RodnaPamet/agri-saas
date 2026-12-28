'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';

import { HintCard, sendPhotoHint, type PhotoHintView } from '@/components/ag/photo-hint-dialog';
import { useAiConsentGate } from '@/components/ai/ai-consent';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { NucleoPhoto, Plus } from '@/components/ui/icons/nucleo';
import { Heading } from '@/components/ui/typography';
import { apiGet } from '@/lib/api-client';
import { readAsDataUrl } from '@/lib/image/read-as-data-url';
import { discardShared, readShared } from '@/lib/pwa/share-stash';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';

import { channelDirectoryPath } from '../channels/directory-path';

import { ChannelDestination, type ShareChannel } from './ChannelDestination';
import { DiaryDestination } from './DiaryDestination';

/**
 * The client half of the share landing (P11.5). Reads what the service
 * worker stashed, shows it, and lets the person choose what becomes of it. It
 * goes nowhere on its own: a hint spends the farm's AI budget, the diary is a
 * compliance register, a channel is public, and the person may have shared to
 * the wrong app. Text and links can only become a channel post.
 *
 * The stash is DISCARDED once the share has been handed on, or the person
 * cancels, so it leaves the device's Agrent storage as soon as it has
 * done its job.
 */
interface Share {
    file: File | null;
    previewUrl: string | null;
    text: string;
}

type Phase =
    | { kind: 'reading' }
    | { kind: 'none' }
    | { kind: 'ready' }
    /** The consent check is out; the photo has not left, so «cancel» still works. */
    | { kind: 'asking' }
    | { kind: 'sending' }
    | { kind: 'shown'; hint: PhotoHintView }
    | { kind: 'error'; message: string };

export function ShareClient({
    tenantSlug,
    photoHint,
    diary,
    channels,
    arrival,
}: {
    tenantSlug: string;
    photoHint: { available: boolean } | null;
    /** May this person record in this farm's diary? */
    diary: boolean;
    /** Are channels switched on for this person? Whether they are in one is read here. */
    channels: boolean;
    arrival: 'empty' | 'failed' | 'lost' | 'unsupported' | null;
}) {
    const t = useTranslations('pwa.share');
    const router = useRouter();
    const apiUrl = useTenantApiUrl();
    const href = useTenantHref();
    const [share, setShare] = useState<Share>({ file: null, previewUrl: null, text: '' });
    const [phase, setPhase] = useState<Phase>({ kind: 'reading' });
    // The one run under way, from the tap to the answer. A ref, not the phase:
    // two taps in one frame both read the old phase.
    const underWay = useRef<object | null>(null);

    useEffect(() => {
        let cancelled = false;
        void readShared().then(async (shared) => {
            if (cancelled) return;
            if (!shared) {
                setPhase({ kind: 'none' });
                return;
            }
            // Without a preview the photo can still be sent.
            const previewUrl = shared.file ? await readAsDataUrl(shared.file).catch(() => null) : null;
            if (cancelled) return;
            setShare({ file: shared.file, previewUrl, text: shared.text });
            setPhase({ kind: 'ready' });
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
        void discardShared();
    }, []);

    const { file, previewUrl, text } = share;
    const hintUsable = file !== null && photoHint !== null && photoHint.available;
    const diaryUsable = file !== null && diary;

    // The feed's own directory read: a channel is offered only to somebody who
    // is in it and not banned, and a retired one is left out by the server.
    const directory = useSWR<{ channels: ShareChannel[] }>(
        channels ? channelDirectoryPath(tenantSlug) : null,
        (url: string) => apiGet<{ channels: ShareChannel[] }>(url),
    );
    const [channelOpen, setChannelOpen] = useState(false);
    const writable = (directory.data?.channels ?? []).filter((c) => c.joined && !c.banned);
    const channelsFailed = channels && !directory.data && directory.error !== undefined;
    const channelsLoading = channels && !directory.data && !channelsFailed;
    // The photo goes to the AI provider: ask the one-time consent first.
    const { ensure, dialog } = useAiConsentGate();

    async function askHint() {
        if (phase.kind !== 'ready' && phase.kind !== 'error') return;
        // Busy BEFORE the consent check, which may wait on the network: a
        // second tap meanwhile would send, and pay for, the photo twice.
        if (underWay.current || !file) return;
        const mine = {};
        underWay.current = mine;
        const before = phase;
        setPhase({ kind: 'asking' });
        const agreed = await ensure();
        if (underWay.current !== mine) return; // cancelled while waiting
        if (!agreed) {
            underWay.current = null;
            setPhase(before);
            return;
        }
        setPhase({ kind: 'sending' });
        const outcome = await sendPhotoHint(tenantSlug, apiUrl('/photo-hint'), file);
        underWay.current = null;
        if (outcome.kind === 'shown') {
            await discardShared();
            setPhase({ kind: 'shown', hint: outcome.hint });
        } else {
            setPhase({ kind: 'error', message: outcome.message ?? t('error') });
        }
    }

    async function cancel() {
        underWay.current = null;
        await discardShared();
        router.push(href('/dashboard'));
    }

    const busy = phase.kind === 'asking' || phase.kind === 'sending';

    // Nothing to offer yet, and the channels are still being read: not an answer.
    if (phase.kind === 'reading' || (phase.kind === 'ready' && channelsLoading && !hintUsable && !diaryUsable)) {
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
                    : arrival === 'empty'
                      ? t('empty')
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

    const title = file ? t('title') : t('titleText');
    return (
        <div className="space-y-section animate-fadeIn" id="share-landing">
            {dialog}
            <div className="space-y-tight">
                <PageBreadcrumbs items={[{ label: title }]} />
                <Heading level={1}>{title}</Heading>
            </div>

            {previewUrl && !channelOpen && (
                // eslint-disable-next-line @next/next/no-img-element -- the person's own shared photo, read on the device; there is no remote address to optimise.
                <img
                    src={previewUrl}
                    alt={t('previewAlt')}
                    id="share-preview"
                    className="max-h-[40svh] w-auto rounded-lg border border-border-subtle object-contain"
                />
            )}

            {text && phase.kind !== 'shown' && !recorded && !channelOpen && (!file || writable.length > 0) && (
                <div className="space-y-tight">
                    <blockquote
                        id="share-text"
                        className="max-h-[30svh] overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border-subtle p-3 text-sm text-content-default"
                    >
                        {text}
                    </blockquote>
                    {file && <p className="text-xs text-content-subtle">{t('textOnlyInChannel')}</p>}
                </div>
            )}

            {phase.kind === 'shown' ? (
                <div className="space-y-default">
                    <HintCard hint={phase.hint} />
                    <Button variant="secondary" onClick={() => router.push(href('/dashboard'))} id="share-done">
                        {t('done')}
                    </Button>
                </div>
            ) : recorded ? null : hintUsable || diaryUsable || writable.length > 0 || channelOpen || channelsFailed ? (
                <div className="space-y-section">
                    {hintUsable && !channelOpen && (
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
                    {diaryUsable && !channelOpen && (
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
                    {/* Kept while open: a channel lost meanwhile must not take the words with it. */}
                    {(writable.length > 0 || channelOpen) && (
                        <ChannelDestination
                            channels={writable}
                            tenantSlug={tenantSlug}
                            file={file}
                            text={text}
                            disabled={busy}
                            open={channelOpen}
                            setOpen={setChannelOpen}
                            onPosted={() => void discardShared()}
                        />
                    )}
                    {channelsFailed && (
                        <ErrorState description={t('channelsFailed')} onRetry={() => void directory.mutate()} />
                    )}
                    {!channelOpen && (
                        <Button variant="ghost" onClick={() => void cancel()} id="share-cancel" disabled={phase.kind === 'sending'}>
                            {t('cancel')}
                        </Button>
                    )}
                </div>
            ) : (
                <div className="space-y-default">
                    <p className="text-sm text-content-muted" id="share-no-destination">
                        {channels
                            ? t(file ? 'joinFirstPhoto' : 'joinFirst')
                            : !file ? t('textUnusable')
                            : photoHint === null ? t('unusableHere') : t('hintUnavailable')}
                    </p>
                    {channels && (
                        <Button variant="primary" onClick={() => router.push(href('/channels'))} id="share-to-channels">
                            {t('toChannels')}
                        </Button>
                    )}
                    <Button variant="secondary" onClick={() => void cancel()} id="share-cancel">
                        {t('cancel')}
                    </Button>
                </div>
            )}

            {diary && file && phase.kind !== 'shown' && (
                <DiaryDestination
                    file={file}
                    previewUrl={previewUrl}
                    open={diaryOpen}
                    setOpen={setDiaryOpen}
                    onRecorded={onRecorded}
                />
            )}
        </div>
    );
}
