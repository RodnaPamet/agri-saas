'use client';

/**
 * The logo of the farm's public page.
 *
 * Logo only, by owner ruling 2026-12-22 ("Only the logo, no photos for now"):
 * a public profile shows no photographs, and the server refuses a gallery
 * (`FARM_BRAND_PHOTOS_UNAVAILABLE`). This field never sends
 * `photoMediaHashes`, so a save leaves any stored ones untouched.
 *
 * Two calls, as the API is built: `POST /farm-brand/media` stores the bytes
 * (scanned, EXIF/GPS stripped, raster only) and answers a hash;
 * `PUT /farm-brand` with `logoMediaHash` is what puts it on the page. The
 * upload never publishes anything by itself.
 *
 * Removal uses the Epic 67 undo window: hidden at once, committed after five
 * seconds. The commit clears the logo ONLY if it is still the one removed — a
 * logo uploaded during the window replaced it, and must not be cleared by a
 * removal of its predecessor. The pending hash is state (it renders) and a ref
 * (the deferred commit reads it), because the page reloads the draft after
 * any save and a reload would otherwise put the removed logo back on screen.
 *
 * The image is read through the owner's own route, `GET /farm-brand/media/{hash}`
 * — the public route answers only once a published page references a hash,
 * so a just-uploaded logo would otherwise show as broken. `next/image` with
 * `unoptimized`, as in the chat bubble: that route authorises per session, so
 * the browser must fetch it itself rather than the server-side optimizer.
 */
import Image from 'next/image';
import { useLayoutEffect, useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { cardVariants } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import { InlineNotice } from '@/components/ui/inline-notice';
import { useToastWithUndo } from '@/components/ui/hooks';
import { cn } from '@/lib/cn';

async function refusal(res: Response): Promise<string | null> {
    const payload = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    return payload?.error?.message ?? null;
}

export function PublicProfileLogoField({
    logo,
    setLogo,
    pending,
    setPending,
    apiUrl,
    disabled,
    onSaved,
}: {
    /** The logo's content hash, or null. Owned by the page, which previews it. */
    logo: string | null;
    setLogo: (next: string | null) => void;
    /**
     * The hash whose removal is inside its undo window, or null. Held by the
     * page so the live preview hides the logo at the same moment this field
     * does; the field keeps a ref of it for the deferred commit.
     */
    pending: string | null;
    setPending: (next: string | null) => void;
    /** `useTenantApiUrl()` from the page, so the two cannot disagree. */
    apiUrl: (path: string) => string;
    disabled: boolean;
    /** Reload the draft after a save, so consent and preview state follow. */
    onSaved: () => Promise<void> | void;
}) {
    const t = useTranslations('admin.publicProfile');
    const triggerUndoToast = useToastWithUndo();
    const input = useRef<HTMLInputElement>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // What a deferred commit compares against. Mirrored after render (refs
    // are not written during render) and kept current by every local change.
    const current = useRef(logo);
    useLayoutEffect(() => {
        current.current = logo;
    }, [logo]);
    const pendingRef = useRef<string | null>(null);
    const markPending = (hash: string | null) => {
        pendingRef.current = hash;
        setPending(hash);
    };

    const shown = logo !== null && logo === pending ? null : logo;

    // Logo writes run ONE AT A TIME, in the order they were asked for. A
    // removal's deferred commit and a new logo's save can otherwise race, and
    // whichever PUT lands last decides the page — a removal landing after a
    // new logo's save would take the new logo down. Each step re-reads
    // `current` when it actually runs, never when it was queued.
    const queue = useRef<Promise<unknown>>(Promise.resolve());
    const serially = <T,>(step: () => Promise<T>): Promise<T> => {
        const run = queue.current.then(step, step);
        queue.current = run.catch(() => undefined);
        return run;
    };

    const save = async (hash: string | null): Promise<void> => {
        const res = await fetch(apiUrl('/farm-brand'), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ logoMediaHash: hash }),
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

    const pick = (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        setError(null);
        setBusy(true);
        void (async () => {
            try {
                const hash = await upload(file);
                await serially(async () => {
                    await save(hash);
                    // Only a SAVED logo supersedes a removal still in its
                    // window. If the save fails the old logo is still public,
                    // so the removal the owner asked for must still happen.
                    markPending(null);
                    current.current = hash;
                    setLogo(hash);
                });
            } catch (err) {
                setError(err instanceof Error && err.message ? err.message : t('saveFailed'));
            } finally {
                setBusy(false);
            }
        })();
    };

    const remove = () => {
        const hash = shown;
        if (!hash) return;
        markPending(hash);
        triggerUndoToast({
            message: t('logoRemoved'),
            undoMessage: t('undo'),
            action: () =>
                serially(async () => {
                    if (pendingRef.current !== hash) return; // superseded or undone
                    // Re-read when the step RUNS: a new logo saved meanwhile
                    // is what the page shows, and removing it is not what was
                    // asked for.
                    if (current.current === hash) {
                        await save(null);
                        if (current.current === hash) {
                            current.current = null;
                            setLogo(null);
                        }
                    }
                    if (pendingRef.current === hash) markPending(null);
                }),
            undoAction: () => {
                if (pendingRef.current === hash) markPending(null);
            },
            onError: (err) => {
                if (pendingRef.current === hash) markPending(null);
                setError(err instanceof Error && err.message ? err.message : t('saveFailed'));
            },
        });
    };

    const locked = disabled || busy;

    return (
        <section className={cn(cardVariants(), 'flex flex-col gap-default')} id="public-profile-logo">
            <div className="flex flex-col gap-tight">
                <Heading level={2}>{t('logoLabel')}</Heading>
                <p className="text-content-muted">{t('logoHelp')}</p>
            </div>

            {error && (
                <InlineNotice variant="error" onDismiss={() => setError(null)}>
                    {error}
                </InlineNotice>
            )}

            <div className="flex flex-wrap items-center gap-default">
                {shown ? (
                    <Image
                        src={apiUrl(`/farm-brand/media/${shown}`)}
                        alt={t('logoLabel')}
                        width={80}
                        height={80}
                        unoptimized
                        className="h-20 w-20 rounded-lg border border-border-subtle object-contain"
                    />
                ) : (
                    <p className="text-content-muted">{t('logoNone')}</p>
                )}
                {/* Driven by the button beside it, which is the control a
                    keyboard and a screen reader reach. The input itself is
                    out of the tab order and the accessibility tree — two
                    controls for one action would be announced twice — and
                    disabled while a save is in flight, so it cannot start a
                    second upload under the first. */}
                <input
                    ref={input}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="sr-only"
                    onChange={pick}
                    tabIndex={-1}
                    aria-hidden="true"
                    disabled={locked}
                    id="public-profile-logo-input"
                />
                <div className="flex flex-wrap gap-tight">
                    <Button
                        type="button"
                        variant="secondary"
                        disabled={locked}
                        onClick={() => input.current?.click()}
                    >
                        {busy ? t('uploading') : shown ? t('logoReplace') : t('logoUpload')}
                    </Button>
                    {shown && (
                        <Button type="button" variant="ghost" disabled={locked} onClick={remove}>
                            {t('logoRemove')}
                        </Button>
                    )}
                </div>
            </div>
        </section>
    );
}
