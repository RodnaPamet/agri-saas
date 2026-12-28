'use client';

import { downscalePhoto } from '@/lib/image/downscale-photo';
import { newOutboxId, outboxHeaders } from '@/lib/offline/outbox';
import type { OfflineSync } from '@/lib/offline/use-offline-sync';

/**
 * One photo onto one diary entry, through `POST /journal/{id}/files` — the route
 * that scans it. The entry's «Снимки» tab and the share page (#3684) both send
 * through here, so a shared photo takes the path of one taken in the app.
 */
export async function sendJournalPhoto({
    submitPhoto,
    url,
    file,
    label,
}: {
    submitPhoto: OfflineSync['submitPhoto'];
    url: string;
    file: File;
    /** What the sync bar calls it while it waits. */
    label: string;
}): Promise<'sent' | 'queued'> {
    const toUpload = await downscalePhoto(file);
    try {
        // Offline-first: sends when online, else queues the downscaled BYTES in
        // the outbox for background-sync replay.
        return await submitPhoto({
            url,
            blob: toUpload,
            fileName: toUpload.name || 'photo.jpg',
            fileType: toUpload.type || 'application/octet-stream',
            label,
        });
    } catch (err) {
        // No IndexedDB (jsdom / private mode), the only store that can hold a
        // Blob: upload directly rather than drop the photo. A terminal 4xx
        // propagates.
        if (!(err instanceof Error && err.message.includes('no IndexedDB'))) throw err;
        await directUpload(url, toUpload);
        return 'sent';
    }
}

async function directUpload(url: string, file: File): Promise<void> {
    const fd = new FormData();
    fd.append('file', file);
    // Carries an idempotency handle like every outbox-bound sender (#924). It is
    // new on each call, so it covers a repeat of this request, not a second tap.
    const res = await fetch(url, {
        method: 'POST',
        headers: outboxHeaders({ id: newOutboxId(), photo: true }),
        body: fd,
    });
    if (res.ok) return;
    let msg: unknown = `Upload failed (${res.status})`;
    try {
        const body = await res.json();
        msg = body?.error?.message || body?.error || msg;
    } catch {
        /* keep default */
    }
    throw new Error(typeof msg === 'string' ? msg : 'Upload failed');
}
