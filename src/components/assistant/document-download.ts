'use client';

/**
 * How the download of each answer's document is going (#3903).
 *
 * Outside its button, because making one takes a minute or two and the button
 * leaves the page with the sheet: a refusal has to be there when the person
 * comes back, and a second press must not make a second document. The object is
 * the key, so what is known goes away together with the conversation.
 */
import { useSyncExternalStore } from 'react';

import type { AssistantDocument } from './stream-client';

export type DownloadState = 'working' | 'signed-out' | { readonly variant: 'info' | 'error'; readonly text: string };

const downloads = new WeakMap<AssistantDocument, DownloadState>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** Undefined before the first press, and again after a file has come. */
export function downloadOf(document: AssistantDocument): DownloadState | undefined {
    return downloads.get(document);
}

export function setDownload(document: AssistantDocument, state: DownloadState | undefined): void {
    if (state === undefined) downloads.delete(document);
    else downloads.set(document, state);
    listeners.forEach((listener) => listener());
}

export function useDownload(document: AssistantDocument): DownloadState | undefined {
    return useSyncExternalStore(
        subscribe,
        () => downloadOf(document),
        () => undefined,
    );
}
