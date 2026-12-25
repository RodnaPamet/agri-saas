'use client';

/**
 * Whether the assistant's panel is on the page, and open (#3903).
 *
 * Apart from `store.ts` because the top bar and the command palette need only
 * this, and they are on pages where the assistant is switched off: importing
 * the store there would load the assistant's code for nobody. At module level,
 * so an open panel is open again after a visit to a page without one.
 */
import { useEffect, useSyncExternalStore } from 'react';

interface AssistantPanelState {
    /** Whether there is a panel on this page to open. */
    readonly mounted: boolean;
    readonly open: boolean;
}

const NO_PANEL: AssistantPanelState = { mounted: false, open: false };

let state = NO_PANEL;
const listeners = new Set<() => void>();

function change(by: Partial<AssistantPanelState>): void {
    state = { ...state, ...by };
    listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function setAssistantOpen(open: boolean): void {
    change({ open });
}

/** The box a question is typed in. */
export const ASSISTANT_QUESTION_ID = 'assistant-question';

/** Open it, and be ready to type also when it was open already. */
export function openAssistant(): void {
    change({ open: true });
    document.getElementById(ASSISTANT_QUESTION_ID)?.focus();
}

export function useAssistantPanel(): AssistantPanelState {
    return useSyncExternalStore(
        subscribe,
        () => state,
        () => NO_PANEL,
    );
}

/** Called by `AssistantMount`, so that nothing offers to open a panel that is not there. */
export function useAssistantMounted(): void {
    useEffect(() => {
        change({ mounted: true });
        return () => change({ mounted: false });
    }, []);
}
