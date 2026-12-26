import type { AssistantAnswerEvent } from '@/app-layer/ai/assistant/stream-events';
import type { Refused } from '@/components/assistant/RefusalNotice';
import { readRefusal } from '@/lib/api-client';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';

export type OfferedDocument = NonNullable<AssistantAnswerEvent['documents']>[number];

/** The document's own route, as its page calls it. */
export function requestFor(farmSlug: string, document: OfferedDocument): [string, RequestInit] {
    const farm = `/api/t/${farmSlug}`;
    switch (document.kind) {
        case 'farm-campaign':
            return [`${farm}/reports/campaign-diary?campaign=${encodeURIComponent(document.campaign)}`, { method: 'POST' }];
        case 'block-register':
            return [
                `${farm}/locations/${encodeURIComponent(document.locationId)}/farm-record`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ from: document.from, to: document.to }),
                },
            ];
        case 'treatment':
            return [`${farm}/journal/treatments/${encodeURIComponent(document.treatmentGroupId)}/farm-record`, {}];
        case 'file':
            return [`${farm}${document.path}`, { method: document.method }];
    }
}

/** Null when the browser has the file, otherwise the server's refusal, if it gave one. */
export async function downloadOffered(farmSlug: string, offered: OfferedDocument): Promise<{ refused: Refused | null } | null> {
    try {
        const [url, init] = requestFor(farmSlug, offered);
        // A whole farm's diary takes longer to draw than an ordinary answer.
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
        if (!res.ok) return { refused: await readRefusal(res) };
        const file = URL.createObjectURL(await res.blob());
        const link = document.createElement('a');
        link.href = file;
        link.download = parseContentDispositionFilename(res.headers.get('Content-Disposition')) ?? (offered.kind === 'file' ? 'agrent' : 'dnevnik.pdf');
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(file);
        return null;
    } catch {
        return { refused: null };
    }
}
