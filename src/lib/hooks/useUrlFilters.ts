'use client';

import { useCallback, useEffect, useLayoutEffect, useState, useRef } from 'react';
import { useSearchParams } from 'next/navigation';

import { useReplaceSearch } from './use-replace-search';

/**
 * URL-driven filter state hook.
 *
 * Reads its values from the browser URL, follows it when a link or Back changes it,
 * and syncs changes back via router.replace().
 * Resets `cursor` when any filter changes.
 *
 * @param keys – URL param keys this hook manages
 * @param serverFilters – Optional pre-parsed filters from the server component.
 *   When provided, these are used as the initial state during SSR (where window
 *   is unavailable), ensuring correct hydration and eliminating the empty-state
 *   flash that occurs when client components hydrate inside RSC pages.
 *
 * NOTE: useSearchParams() needs a Suspense boundary on a page that is rendered at
 * build time. The pages that use this hook are rendered per request.
 */
export function useUrlFilters(
    keys: string[],
    serverFilters?: Record<string, string>,
) {
    const replaceSearch = useReplaceSearch();
    const searchParams = useSearchParams();

    // Read from browser URL (safe for client components)
    const readFromUrl = useCallback((): Record<string, string> => {
        if (typeof window === 'undefined') return serverFilters ?? {};
        const params = new URLSearchParams(window.location.search);
        const result: Record<string, string> = {};
        for (const key of keys) {
            const v = params.get(key);
            if (v) result[key] = v;
        }
        return result;
    }, [keys, serverFilters]);

    const [filters, setFilters] = useState<Record<string, string>>(() => {
        // During SSR, use server-provided filters if available.
        // During client render, read from window.location.
        if (typeof window === 'undefined') return serverFilters ?? {};
        return readFromUrl();
    });
    const filtersRef = useRef<Record<string, string>>(filters);

    // Keep ref in sync if state updates externally
    useEffect(() => {
        filtersRef.current = filters;
    }, [filters]);

    const seenAddress = useRef<string | null>(null);
    const followUrl = useCallback(() => {
        seenAddress.current = window.location.search;
        const next = readFromUrl();
        // Our own write landing, or another part of the address changing,
        // leaves the values as they are.
        if (keys.every((key) => next[key] === filtersRef.current[key])) return;
        filtersRef.current = next;
        setFilters(next);
    }, [keys, readFromUrl]);

    // On mount, because the server's values can differ from the address, and
    // then whenever the address changes, such as a link to this page while it
    // is open (#3903). Only when it CHANGES: while a write of ours is on its
    // way, the address is behind the values.
    useLayoutEffect(() => {
        if (window.location.search !== seenAddress.current) followUrl();
    }, [searchParams, followUrl]);

    // Push filters to URL
    const pushToUrl = useCallback(
        (newFilters: Record<string, string>) =>
            replaceSearch((params) => {
                for (const key of keys) {
                    if (newFilters[key]) {
                        params.set(key, newFilters[key]);
                    } else {
                        params.delete(key);
                    }
                }
            }),
        [replaceSearch, keys],
    );

    // Set a single filter value
    const setFilter = useCallback(
        (key: string, value: string) => {
            const nextState = { ...filtersRef.current };
            if (value) {
                nextState[key] = value;
            } else {
                delete nextState[key];
            }
            
            filtersRef.current = nextState;
            setFilters(nextState);
            pushToUrl(nextState);
        },
        [pushToUrl],
    );

    // Clear all filters
    const clearFilters = useCallback(() => {
        filtersRef.current = {};
        setFilters({});
        pushToUrl({});
    }, [pushToUrl]);

    // Sync from URL on popstate (browser back/forward)
    useEffect(() => {
        window.addEventListener('popstate', followUrl);
        return () => window.removeEventListener('popstate', followUrl);
    }, [followUrl]);

    const hasActiveFilters = Object.keys(filters).length > 0;

    return { filters, setFilter, clearFilters, hasActiveFilters };
}
