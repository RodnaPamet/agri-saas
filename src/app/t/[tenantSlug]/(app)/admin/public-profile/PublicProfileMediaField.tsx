'use client';

/**
 * The logo and gallery of the farm's public page — owner ruling 2026-12-22.
 *
 * Two calls per image, as the API is built: `POST /farm-brand/media` stores
 * the bytes (scanned, EXIF/GPS stripped, raster only) and answers a hash;
 * `PUT /farm-brand` with `logoMediaHash` / `photoMediaHashes` is what puts it
 * on the page. The upload never publishes anything by itself.
 *
 * The list is REPLACED on every save, so a reorder or a removal is a save of
 * the list the owner now sees. Every save sends the CURRENT list from a ref,
 * never one captured when the action began: a removal commits five seconds
 * after the click (the Epic 67 undo window), and an upload in that window
 * must not resurrect the photo, nor the removal drop the upload.
 *
 * Images are read through the owner's own route, `GET /farm-brand/media/{hash}`
 * — the public route answers only once a published page references a hash,
 * so a just-uploaded photo would otherwise show as broken. `next/image` with
 * `unoptimized`, as in the chat bubble: that route authorises per session, so
 * the browser must fetch it itself rather than the server-side optimizer.
 */
import Image from 'next/image';
import { useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { cardVariants } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import { ChevronLeft } from '@/components/ui/icons/nucleo/chevron-left';
import { ChevronRight } from '@/components/ui/icons/nucleo/chevron-right';
import { InlineNotice } from '@/components/ui/inline-notice';
import { useToastWithUndo } from '@/components/ui/hooks';
import { cn } from '@/lib/cn';

/** Mirrors `FARM_BRAND_MAX_PHOTOS`; the server refuses a seventh either way. */
export const MAX_PHOTOS = 6;

export interface FarmMedia {
    logo: string | null;
    photos: string[];
}

async function refusal(res: Response): Promise<string | null> {
    const payload = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    return payload?.error?.message ?? null;
}

export function PublicProfileMediaField({
    media,
    setMedia,
    apiUrl,
    disabled,
    onSaved,
}: {
    media: FarmMedia;
    setMedia: (next: FarmMedia) => void;
    /** `useTenantApiUrl()` from the page, so the two cannot disagree. */
    apiUrl: (path: string) => string;
    disabled: boolean;
    /** Reload the draft after a save, so consent and preview state follow. */
    onSaved: () => Promise<void> | void;
}) {
    const t = useTranslations('admin.publicProfile');
    const triggerUndoToast = useToastWithUndo();
    const logoInput = useRef<HTMLInputElement>(null);
    const photoInput = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // The list a save sends. Updated synchronously with every local change so
    // a deferred commit reads what the owner sees NOW.
    const latest = useRef(media);
    // A reload from the page arrives as a new `media` prop; mirror it after
    // render (refs are not written during render). `apply` keeps it current
    // between a local change and that render.
    useLayoutEffect(() => {
        latest.current = media;
    }, [media]);
    const apply = (next: FarmMedia) => {
        latest.current = next;
        setMedia(next);
    };

    // Removals inside their undo window. Kept apart from `media` because the
    // page reloads the draft after any save, and a reload during the window
    // would put the photo back into `media` — then the deferred commit would
    // send a list that still holds it, and the removal would silently not
    // happen. Every save and every render subtracts these.
    // The ref is what a deferred save reads; the state is what renders.
    const pendingRemovals = useRef(new Set<string>());
    const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
    const syncPending = () => setPending(new Set(pendingRemovals.current));
    const outgoing = (): FarmMedia => ({
        logo:
            latest.current.logo && pendingRemovals.current.has(latest.current.logo)
                ? null
                : latest.current.logo,
        photos: latest.current.photos.filter((h) => !pendingRemovals.current.has(h)),
    });
    const shown = {
        logo: media.logo && pending.has(media.logo) ? null : media.logo,
        photos: media.photos.filter((h) => !pending.has(h)),
    };

    const ownUrl = (hash: string) => apiUrl(`/farm-brand/media/${hash}`);

    const save = async (): Promise<void> => {
        const res = await fetch(apiUrl('/farm-brand'), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
                logoMediaHash: outgoing().logo,
                photoMediaHashes: outgoing().photos,
            }),
        });
        if (!res.ok) throw new Error((await refusal(res)) ?? t('saveFailed'));
        await onSaved();
    };

    const upload = async (file: File): Promise<string> => {
        const body = new FormData();
        body.append('file', file);
        const res = await fetch(apiUrl('/farm-brand/media'), {
            method: 'POST',
            body,
            credentials: 'same-origin',
        });
        if (!res.ok) throw new Error((await refusal(res)) ?? t('uploadFailed'));
        const { hash } = (await res.json()) as { hash: string };
        return hash;
    };

    const run = async (work: () => Promise<void>) => {
        setError(null);
        setBusy(true);
        try {
            await work();
        } catch (err) {
            setError(err instanceof Error && err.message ? err.message : t('saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    const pickLogo = (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        void run(async () => {
            const hash = await upload(file);
            apply({ ...latest.current, logo: hash });
            await save();
        });
    };

    const pickPhoto = (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        void run(async () => {
            const hash = await upload(file);
            // The same bytes give the same hash; a second entry would be the
            // same picture twice, and the server would store it twice.
            if (outgoing().photos.includes(hash)) {
                throw new Error(t('photoDuplicate'));
            }
            if (outgoing().photos.length >= MAX_PHOTOS) {
                throw new Error(t('photosFull', { max: MAX_PHOTOS }));
            }
            // A photo re-added while its removal is still pending is simply
            // kept: cancel the removal rather than list it twice.
            pendingRemovals.current.delete(hash);
            syncPending();
            const kept = latest.current.photos.filter((h) => h !== hash);
            apply({ ...latest.current, photos: [...kept, hash] });
            await save();
        });
    };

    /** Swap two VISIBLE photos; a photo pending removal keeps its slot. */
    const move = (visibleIndex: number, delta: -1 | 1) => {
        const visible = outgoing().photos;
        const a = visible[visibleIndex];
        const b = visible[visibleIndex + delta];
        if (!a || !b) return;
        const photos = latest.current.photos.map((h) => (h === a ? b : h === b ? a : h));
        apply({ ...latest.current, photos });
        void run(save);
    };

    /**
     * Remove with the Epic 67 undo window: hidden at once, committed after
     * five seconds, and Undo means the write never happens. The row stays in
     * `media` until the commit, so Undo restores it in its own place.
     */
    const removeLater = (hash: string, message: string) => {
        pendingRemovals.current.add(hash);
        syncPending(); // re-render without it
        triggerUndoToast({
            message,
            undoMessage: t('undo'),
            action: async () => {
                await save();
                pendingRemovals.current.delete(hash);
                syncPending();
                apply({
                    logo: latest.current.logo === hash ? null : latest.current.logo,
                    photos: latest.current.photos.filter((h) => h !== hash),
                });
            },
            undoAction: () => {
                pendingRemovals.current.delete(hash);
                syncPending();
            },
            onError: (err) => {
                pendingRemovals.current.delete(hash);
                syncPending();
                setError(err instanceof Error && err.message ? err.message : t('saveFailed'));
            },
        });
    };

    const removePhoto = (hash: string) => removeLater(hash, t('photoRemoved'));
    const removeLogo = () => {
        if (shown.logo) removeLater(shown.logo, t('logoRemoved'));
    };

    const locked = disabled || busy;
    const full = shown.photos.length >= MAX_PHOTOS;

    return (
        <section className={cn(cardVariants(), 'flex flex-col gap-default')} id="public-profile-media">
            <div className="flex flex-col gap-tight">
                <Heading level={2}>{t('mediaHeading')}</Heading>
                <p className="text-content-muted">{t('mediaHelp')}</p>
            </div>

            {error && (
                <InlineNotice variant="error" onDismiss={() => setError(null)}>
                    {error}
                </InlineNotice>
            )}

            {/* ── logo ── */}
            <div className="flex flex-col gap-tight">
                <Heading level={3}>{t('logoLabel')}</Heading>
                <div className="flex flex-wrap items-center gap-default">
                    {shown.logo ? (
                        <Image
                            src={ownUrl(shown.logo)}
                            alt={t('logoLabel')}
                            width={80}
                            height={80}
                            unoptimized
                            className="h-20 w-20 rounded-lg border border-border-subtle object-cover"
                        />
                    ) : (
                        <p className="text-content-muted">{t('logoNone')}</p>
                    )}
                    <input
                        ref={logoInput}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="sr-only"
                        onChange={pickLogo}
                        aria-label={shown.logo ? t('logoReplace') : t('logoUpload')}
                        id="public-profile-logo-input"
                    />
                    <div className="flex flex-wrap gap-tight">
                        <Button
                            type="button"
                            variant="secondary"
                            disabled={locked}
                            onClick={() => logoInput.current?.click()}
                        >
                            {busy ? t('uploading') : shown.logo ? t('logoReplace') : t('logoUpload')}
                        </Button>
                        {shown.logo && (
                            <Button type="button" variant="ghost" disabled={locked} onClick={removeLogo}>
                                {t('logoRemove')}
                            </Button>
                        )}
                    </div>
                </div>
            </div>

            {/* ── gallery ── */}
            <div className="flex flex-col gap-tight">
                <Heading level={3}>
                    {t('photosLabel', { count: shown.photos.length, max: MAX_PHOTOS })}
                </Heading>
                {shown.photos.length === 0 ? (
                    <p className="text-content-muted">{t('photosNone')}</p>
                ) : (
                    <ol className="grid grid-cols-2 gap-default sm:grid-cols-3">
                        {shown.photos.map((hash, i) => (
                            <li key={hash} className="flex flex-col gap-tight">
                                <Image
                                    src={ownUrl(hash)}
                                    alt={t('photoAlt', { n: i + 1 })}
                                    width={320}
                                    height={240}
                                    unoptimized
                                    className="aspect-[4/3] w-full rounded-lg border border-border-subtle object-cover"
                                />
                                <div className="flex flex-wrap gap-tight">
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        disabled={locked || i === 0}
                                        onClick={() => move(i, -1)}
                                        aria-label={t('photoMoveEarlier', { n: i + 1 })}
                                        size="icon"
                                    >
                                        <ChevronLeft />
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        disabled={locked || i === shown.photos.length - 1}
                                        onClick={() => move(i, 1)}
                                        aria-label={t('photoMoveLater', { n: i + 1 })}
                                        size="icon"
                                    >
                                        <ChevronRight />
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        disabled={locked}
                                        onClick={() => removePhoto(hash)}
                                        aria-label={t('photoRemove', { n: i + 1 })}
                                    >
                                        {t('photoRemove', { n: i + 1 })}
                                    </Button>
                                </div>
                            </li>
                        ))}
                    </ol>
                )}
                <input
                    ref={photoInput}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="sr-only"
                    onChange={pickPhoto}
                    aria-label={t('photoAdd')}
                    id="public-profile-photo-input"
                />
                {full ? (
                    <p className="text-content-muted">{t('photosFull', { max: MAX_PHOTOS })}</p>
                ) : (
                    <div>
                        <Button
                            type="button"
                            variant="secondary"
                            disabled={locked}
                            onClick={() => photoInput.current?.click()}
                        >
                            {busy ? t('uploading') : t('photoAdd')}
                        </Button>
                    </div>
                )}
            </div>
        </section>
    );
}
