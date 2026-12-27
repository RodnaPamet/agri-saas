'use client';

/**
 * The farm's own logo (#3634): the picture in the phone's gold «Дом» button,
 * which every member sees. Owner and admins set it here (owner 2026-12-20);
 * until they do, the phone draws the Agrent icon, and so does this preview.
 *
 * The file goes up as the user picked it (JPEG or WebP, or PNG turned into
 * WebP here); the server squares, strips and re-encodes it.
 */
import { useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { cardVariants } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { cn } from '@/lib/cn';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';

/** A PNG becomes WebP in the browser: the server takes JPEG and WebP only. */
async function uploadable(file: File): Promise<Blob> {
    if (file.type === 'image/jpeg' || file.type === 'image/webp') return file;
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.92));
    if (!blob) throw new Error('encode');
    return blob;
}

async function refusal(res: Response): Promise<string | null> {
    const payload = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    return payload?.error?.message ?? null;
}

export function FarmLogoField() {
    const t = useTranslations('admin.farmProfile');
    const apiUrl = useTenantApiUrl();
    const fileRef = useRef<HTMLInputElement>(null);
    // A changing query string so the preview reloads after a change; the
    // route revalidates by ETag anyway.
    const [version, setVersion] = useState(0);
    const [hasLogo, setHasLogo] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [confirmingRemove, setConfirmingRemove] = useState(false);

    async function handlePick(e: ChangeEvent<HTMLInputElement>) {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        setError(null);
        setBusy(true);
        try {
            const body = new FormData();
            body.append('file', await uploadable(file), 'logo');
            const res = await fetch(apiUrl('/farm-logo'), { method: 'POST', body, credentials: 'same-origin' });
            if (!res.ok) throw new Error((await refusal(res)) ?? t('logoUploadFailed'));
            setHasLogo(true);
            setVersion((v) => v + 1);
        } catch (err) {
            setError(err instanceof Error && err.message !== 'encode' ? err.message : t('logoUploadFailed'));
        } finally {
            setBusy(false);
        }
    }

    async function handleRemove() {
        setError(null);
        setBusy(true);
        try {
            const res = await fetch(apiUrl('/farm-logo'), { method: 'DELETE', credentials: 'same-origin' });
            if (!res.ok) throw new Error(t('logoRemoveFailed'));
            setHasLogo(false);
        } catch {
            setError(t('logoRemoveFailed'));
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className={cn(cardVariants(), 'space-y-default')} data-testid="farm-logo-field">
            <Explained title={<Heading level={2}>{t('logoHeading')}</Heading>} name={t('logoHeading')}>
                {t('logoAbout')}
            </Explained>
            <div className="flex items-center gap-default">
                {/* The phone's ring, in small: the logo in a gold circle. */}
                <span className="inline-flex h-20 w-20 shrink-0 items-center justify-center rounded-full p-1 bg-[conic-gradient(from_0deg,#f6dd8c,#b98d1c,#e8c35a,#8f6a10,#f6dd8c)]">
                    {/* eslint-disable-next-line @next/next/no-img-element -- an authenticated, revalidated route; next/image would proxy it */}
                    <img
                        src={hasLogo ? `${apiUrl('/farm-logo')}?v=${version}` : '/icon-192.png'}
                        alt={hasLogo ? t('logoAlt') : t('logoDefaultAlt')}
                        className="h-full w-full rounded-full object-cover"
                        onError={() => setHasLogo(false)}
                        data-testid="farm-logo-preview"
                    />
                </span>
                <div className="flex flex-wrap gap-tight">
                    <input
                        ref={fileRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        className="sr-only"
                        onChange={handlePick}
                        data-testid="farm-logo-input"
                    />
                    <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => fileRef.current?.click()}
                    >
                        {busy ? t('saving') : hasLogo ? t('logoChange') : t('logoUpload')}
                    </Button>
                    {hasLogo && (
                        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmingRemove(true)}>
                            {t('logoRemove')}
                        </Button>
                    )}
                </div>
            </div>
            {error && (
                <p className="text-xs text-content-error" role="alert" data-testid="farm-logo-error">
                    {error}
                </p>
            )}
            {/* Everyone on the farm loses the logo on their phone, so ask. */}
            <ConfirmDialog
                showModal={confirmingRemove}
                setShowModal={(open) => setConfirmingRemove(typeof open === 'function' ? open(confirmingRemove) : open)}
                tone="danger"
                title={t('logoRemoveTitle')}
                description={t('logoRemoveDesc')}
                confirmLabel={t('logoRemove')}
                onConfirm={handleRemove}
            />
        </div>
    );
}
