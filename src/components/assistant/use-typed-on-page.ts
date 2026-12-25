'use client';

import { useCallback, useEffect, useRef } from 'react';

/**
 * Whether the person has typed something into the page they are on, which
 * leaving it would lose (#3903). The pages keep their fields each in its own
 * way, so this listens instead of asking them.
 *
 * A search is not something to lose. A window over the page is left out too:
 * the assistant cannot be used while one is open, and once it is closed there
 * is nothing left in it.
 */
export function useTypedOnPage(pathname: string): () => boolean {
    const typed = useRef(false);

    useEffect(() => {
        typed.current = false;
    }, [pathname]);

    useEffect(() => {
        const note = (event: Event) => {
            const field = event.target;
            if (!(field instanceof HTMLElement)) return;
            if (field.closest('[data-assistant], [role="dialog"], [role="search"], [role="combobox"]')) return;
            if (field instanceof HTMLInputElement && field.type === 'search') return;
            typed.current = true;
        };
        document.addEventListener('input', note, true);
        return () => document.removeEventListener('input', note, true);
    }, []);

    return useCallback(() => typed.current, []);
}
