'use client';

import { useCallback, useEffect, useRef } from 'react';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';

/**
 * Whether leaving the page would lose something the person put into it (#3903).
 *
 * Most forms say so themselves (`@/lib/unsaved/registry`). For those that do
 * not, this listens for typing, windows over the page included: an answer can
 * arrive while one is open. A field that is gone has nothing left in it, and a
 * search is not something to lose.
 */
export function useTypedOnPage(pathname: string): () => boolean {
    const typed = useRef(new Set<Element>());

    useEffect(() => {
        typed.current.clear();
    }, [pathname]);

    useEffect(() => {
        const note = (event: Event) => {
            const field = event.target;
            if (!(field instanceof HTMLElement)) return;
            if (field.closest('[data-assistant], [role="search"], [role="combobox"]')) return;
            if (field instanceof HTMLInputElement && field.type === 'search') return;
            // After the page has drawn: a form that speaks for itself also says
            // when it is saved, and its fields may stay on the page.
            setTimeout(() => {
                if (!hasUnsavedChanges()) typed.current.add(field);
            });
        };
        document.addEventListener('input', note, true);
        return () => document.removeEventListener('input', note, true);
    }, []);

    return useCallback(() => hasUnsavedChanges() || [...typed.current].some((field) => field.isConnected), []);
}
