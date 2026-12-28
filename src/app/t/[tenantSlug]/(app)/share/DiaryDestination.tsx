'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { apiGet } from '@/lib/api-client';
import { sendJournalPhoto } from '@/lib/journal/send-photo';
import { PhotoTooLargeError } from '@/lib/offline/outbox';
import { useOfflineSync } from '@/lib/offline/use-offline-sync';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';

import { TreatmentEntryModal, type TreatmentSaved } from '../journal/TreatmentEntryModal';

/**
 * A shared photo on a NEW diary entry (#3684).
 *
 * The diary is a compliance register, so nothing is recorded by the share: this
 * opens the diary's own form with the photo shown on it, the person fills it in
 * and saves it, and only then does the photo go to the entry, through the
 * route the entry's «Снимки» tab uses.
 *
 * A treatment is one entry per parcel, folded into one row. The photo goes on
 * the entry that row opens, so it is where the person will look for it.
 */

interface DiaryPage {
    rows: { id: string; treatment?: { treatmentGroupId: string } | null }[];
    nextCursor: string | null;
}

/** Pages of ONE day's rows; far more than a farm records in a day. */
const MAX_PAGES = 5;

async function entryOf(
    apiUrl: (path: string) => string,
    treatmentGroupId: string,
    day: string,
): Promise<string | null> {
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const query = new URLSearchParams({ limit: '100', occurredOn: `${day}|${day}` });
        if (cursor) query.set('cursor', cursor);
        const read: DiaryPage = await apiGet<DiaryPage>(apiUrl(`/journal?${query}`));
        const row = read.rows.find((r) => r.treatment?.treatmentGroupId === treatmentGroupId);
        if (row) return row.id;
        if (!read.nextCursor) return null;
        cursor = read.nextCursor;
    }
    return null;
}

type Result =
    | { kind: 'attaching' }
    /** The entry itself waits for a connection, so there is nothing to put the photo on yet. */
    | { kind: 'waiting' }
    | { kind: 'refused' }
    | { kind: 'failed'; saved: TreatmentSaved; tooLarge: boolean };

export function DiaryDestination({
    file,
    previewUrl,
    open,
    setOpen,
    onRecorded,
}: {
    file: File;
    previewUrl: string | null;
    open: boolean;
    setOpen: (next: boolean) => void;
    /** The entry was saved: the share is used up, whatever becomes of the photo. */
    onRecorded: () => void;
}) {
    const t = useTranslations('pwa.share');
    const router = useRouter();
    const apiUrl = useTenantApiUrl();
    const href = useTenantHref();
    const { submit, submitPhoto } = useOfflineSync();
    const [result, setResult] = useState<Result | null>(null);
    // Two taps on «опитайте пак» in one frame both see the old result.
    const attaching = useRef(false);
    // Somebody who went elsewhere meanwhile is not pulled back to the entry.
    const here = useRef(false);
    useEffect(() => {
        here.current = true;
        return () => {
            here.current = false;
        };
    }, []);

    const attach = useCallback(
        async (saved: TreatmentSaved) => {
            if (attaching.current) return;
            attaching.current = true;
            setResult({ kind: 'attaching' });
            try {
                const entryId = saved.treatmentGroupId
                    ? await entryOf(apiUrl, saved.treatmentGroupId, saved.occurredOn)
                    : null;
                if (!entryId) {
                    setResult({ kind: 'failed', saved, tooLarge: false });
                    return;
                }
                await sendJournalPhoto({
                    submitPhoto,
                    url: apiUrl(`/journal/${entryId}/files`),
                    file,
                    label: t('diaryPhotoLabel'),
                });
                // The entry shows the photo, or the sync bar with it waiting.
                if (here.current) router.push(href(`/journal/${entryId}`));
            } catch (err) {
                setResult({ kind: 'failed', saved, tooLarge: err instanceof PhotoTooLargeError });
            } finally {
                attaching.current = false;
            }
        },
        [apiUrl, file, href, router, submitPhoto, t],
    );

    const onSaved = (saved: TreatmentSaved) => {
        onRecorded();
        if (saved.delivery === 'sent') void attach(saved);
        else setResult({ kind: saved.delivery === 'queued' ? 'waiting' : 'refused' });
    };

    if (result === null) {
        return (
            <TreatmentEntryModal
                open={open}
                setOpen={setOpen}
                offlineSubmit={submit}
                onSaved={onSaved}
                photoUrl={previewUrl}
            />
        );
    }
    if (result.kind === 'attaching') {
        return (
            <p role="status" className="text-sm text-content-muted" id="share-diary-attaching">
                {t('diaryAttaching')}
            </p>
        );
    }
    return (
        <div className="space-y-default" id="share-diary-result">
            <p role={result.kind === 'waiting' ? 'status' : 'alert'} className="text-sm text-content-default">
                {result.kind === 'waiting'
                    ? t('diaryWaiting')
                    : result.kind === 'refused'
                      ? t('diaryRefused')
                      : result.tooLarge
                        ? t('diaryPhotoTooLarge')
                        : t('diaryPhotoFailed')}
            </p>
            <div className="flex flex-wrap gap-tight">
                {result.kind === 'failed' && !result.tooLarge && (
                    <Button variant="primary" onClick={() => void attach(result.saved)} id="share-diary-retry">
                        {t('diaryRetry')}
                    </Button>
                )}
                <Button variant="secondary" onClick={() => router.push(href('/journal'))} id="share-to-diary">
                    {t('toDiary')}
                </Button>
            </div>
        </div>
    );
}
