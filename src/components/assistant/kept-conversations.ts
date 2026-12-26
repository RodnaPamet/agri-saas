import { useSyncExternalStore } from 'react';
import type { AssistantTurn } from '@/components/assistant/turns';

/** What is to be said about a conversation opened from the past ones. */
export interface Reopened {
    /** Its oldest turns were left out. */
    readonly truncated: boolean;
    /** The other farm it belongs to, where alone it can be continued. */
    readonly otherFarm?: string;
}

/**
 * Each farm's conversation, for when the person has been outside the farm and
 * comes back. In memory: signing out loads the page anew.
 */
export const conversations = new Map<
    string,
    { turns: readonly AssistantTurn[]; id: string | undefined; reopened?: Reopened }
>();

/**
 * Deleted, or waiting for «Върни». Kept here because the undo window outlives
 * the list, the panel and each farm's cache. A deleted id stays: a list that
 * was not read again must not show it.
 */
let deleting: ReadonlySet<string> = new Set();
const NONE: ReadonlySet<string> = new Set();
const watchers = new Set<() => void>();

export const isDeleting = (id: string | undefined) => id !== undefined && deleting.has(id);

export function setDeleting(id: string, is: boolean): void {
    const next = new Set(deleting);
    if (is) next.add(id);
    else next.delete(id);
    deleting = next;
    for (const tell of watchers) tell();
}

const watch = (tell: () => void) => {
    watchers.add(tell);
    return () => void watchers.delete(tell);
};
export const useDeleting = () =>
    useSyncExternalStore(
        watch,
        () => deleting,
        () => NONE,
    );

type Forgotten = (matches: (id: string | undefined) => boolean) => void;
const onScreen = new Set<Forgotten>();

/** For a conversation on the screen, which holds its turns itself. */
export const onForgotten = (forgotten: Forgotten) => {
    onScreen.add(forgotten);
    return () => void onScreen.delete(forgotten);
};

/** The server deleted it (without an id, all of them), so no farm keeps it here either. */
export function forgetConversations(id?: string): void {
    const matches = (kept: string | undefined) => kept !== undefined && (id === undefined || kept === id);
    for (const [farm, kept] of conversations) if (matches(kept.id)) conversations.delete(farm);
    for (const forgotten of onScreen) forgotten(matches);
}
