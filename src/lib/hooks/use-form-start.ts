'use client';

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { FORM_START_EVENT, takeFormStart } from '@/lib/assistant/form-start';
import type { PageFormName, PageFormStart } from '@/lib/assistant/page-forms';

/**
 * The start the assistant left for a form on this page, if any (#3891).
 *
 * The page shows the form open while `start` is set, filled from its values.
 * Nothing is saved by it. `done` forgets the start, and `closing` wraps the
 * form's own `setOpen` so that closing it does: the next time the person opens
 * the form themselves, it is empty.
 *
 * `mayWrite` is the page's own condition for having the form at all. Without
 * it the start is left alone.
 */
export function useFormStart(form: PageFormName, mayWrite: boolean) {
    const [start, setStart] = useState<PageFormStart | null>(null);

    useEffect(() => {
        if (!mayWrite) return;
        const take = () => {
            const waiting = takeFormStart(form);
            if (waiting !== null) setStart(waiting);
        };
        take();
        window.addEventListener(FORM_START_EVENT, take);
        return () => window.removeEventListener(FORM_START_EVENT, take);
    }, [form, mayWrite]);

    const done = useCallback(() => setStart(null), []);
    const closing = useCallback(
        (setOpen: Dispatch<SetStateAction<boolean>>): Dispatch<SetStateAction<boolean>> =>
            (next) => {
                setOpen(next);
                if (!(typeof next === 'function' ? next(true) : next)) setStart(null);
            },
        [],
    );
    return { start, done, closing };
}

/**
 * For a page that keeps the fields of its form in its own state: `fill` writes
 * the values there once, as soon as the page is `ready` for them, and the start
 * is forgotten. A list that reloads afterwards, or anything else the page draws
 * again for, never writes over what the person has typed since.
 */
export function useFillOnce(
    start: PageFormStart | null,
    ready: boolean,
    fill: (start: PageFormStart) => void,
    done: () => void,
) {
    // What `fill` sees is the page as it is now, not as it was when the start came.
    const latest = useRef(fill);
    useEffect(() => {
        latest.current = fill;
    });
    useEffect(() => {
        if (start === null || !ready) return;
        latest.current(start);
        done();
    }, [start, ready, done]);
}
