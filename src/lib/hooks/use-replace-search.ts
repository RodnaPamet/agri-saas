'use client';

import { useCallback, useEffect, useLayoutEffect } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/**
 * The last search part a list asked for, with the address it was asked over.
 *
 * `window.location` changes only when a navigation lands, and a newer
 * navigation replaces one still on its way. So a second change built from
 * `window.location` would drop the first one. Shared by every hook on the
 * page, because the filters and the tab of one list are written by two.
 */
let requested: { over: string; search: string } | null = null;

const here = () => window.location.pathname + window.location.search;
const forget = () => {
    requested = null;
};
// The address moved, so the request has landed or something replaced it. Kept,
// it would come back to life with the next visit to the same address.
const forgetIfMoved = () => {
    if (requested?.over !== here()) forget();
};

/**
 * Returns a function that changes the search part of the address. The change
 * is made to the last address requested, not only to the one that has landed.
 * `cursor` is always dropped: it belongs to the list before the change.
 */
export function useReplaceSearch() {
    const router = useRouter();
    const pathname = usePathname();
    const searchParams = useSearchParams();

    useLayoutEffect(forgetIfMoved, [searchParams]);

    useEffect(() => {
        // Back and Forward cancel a request on its way, also when they lead to
        // the same address.
        window.addEventListener('popstate', forget);
        return () => {
            window.removeEventListener('popstate', forget);
            // Leaving the page. A picker closing on it moves nothing.
            forgetIfMoved();
        };
    }, []);

    return useCallback(
        (change: (params: URLSearchParams) => void) => {
            if (typeof window === 'undefined') return;
            const over = here();
            const params = new URLSearchParams(
                requested?.over === over ? requested.search : window.location.search,
            );
            params.delete('cursor');
            change(params);
            const search = params.toString();
            requested = { over, search };
            router.replace(`${pathname}${search ? `?${search}` : ''}`, { scroll: false });
        },
        [router, pathname],
    );
}
