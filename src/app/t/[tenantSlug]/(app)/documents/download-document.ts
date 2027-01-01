'use client';

import { parseApiError } from '@/lib/api-client';
import { parseContentDispositionFilename } from '@/lib/http/content-disposition';

/**
 * Save a library file on this device. Null when it went; otherwise the server's
 * own words for why not, or an empty string when it gave none.
 */
export async function downloadDocument(farmSlug: string, id: string, name: string | null): Promise<string | null> {
    const res = await fetch(`/api/t/${farmSlug}/documents/${id}/content`);
    if (!res.ok) return (await parseApiError(res)).message ?? '';
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = parseContentDispositionFilename(res.headers.get('Content-Disposition')) ?? name ?? 'document';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    return null;
}
