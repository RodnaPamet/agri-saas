'use client';

/**
 * The people the reader has blocked — THEIR OWN blocks (#3849).
 *
 * One read of `GET /api/social/blocks` behind both thread headers and the
 * account list, so a block lifted in one place shows in the others. The route
 * never returns a block made AGAINST the caller, which is why the two headers
 * ask here rather than each growing a field that could leak it.
 *
 * With the flag off nothing is requested: the key is null.
 */
import useSWR from 'swr';

import { apiGet } from '@/lib/api-client';

export interface OwnBlock {
    blockedUserId: string;
    createdAt: string;
    /** Their PUBLISHED name, or null. */
    name: string | null;
}

export function useOwnBlocks(enabled: boolean) {
    const { data, error, mutate } = useSWR<{ blocks: OwnBlock[] }>(
        enabled ? '/api/social/blocks' : null,
        (url: string) => apiGet<{ blocks: OwnBlock[] }>(url),
    );
    const blocks = data?.blocks;
    return {
        blocks,
        error,
        /** False until the list has loaded. Blocking twice is one row, so a wrong «Блокирай» for a moment does no harm. */
        isBlocked: (userId: string | null) =>
            Boolean(userId && blocks?.some((b) => b.blockedUserId === userId)),
        refresh: () => { void mutate(); },
    };
}
