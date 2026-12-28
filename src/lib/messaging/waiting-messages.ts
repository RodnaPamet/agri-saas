/**
 * Direct messages written with no connection (#4079).
 *
 * They wait HERE, in the memory of the open page, and nowhere else: not in
 * `localStorage`, not in IndexedDB, not in the offline outbox. The words are
 * encrypted at rest on the server, and a phone that is lost, sold or handed on
 * must not hold them in the clear (owner ruling 2026-12-28). So the browser
 * asks before a page with something unsent is closed, and signing out drops
 * them.
 *
 * Module level rather than React state, so a message keeps waiting while the
 * person moves about the app and comes back.
 *
 * ## One key for one message, whatever happens
 *
 * The key is made when the person presses «Изпрати» and every attempt carries
 * it, so an attempt whose answer was lost and the next one are one message to
 * the server. That is what makes trying again safe at all.
 *
 * ## What each answer means
 *
 * - No connection: it waits, for as long as the page is open. Only a request
 *   that did not get out says so. `navigator.onLine` is not asked: behind some
 *   VPNs and virtual networks it is false for ever while requests work.
 * - A timeout, a 5xx, a conflict or an answer that cannot be read: it MAY have
 *   been stored. Tried again with the same key and growing pauses, and after
 *   `MAX_UNCLEAR` of those it is handed to the person: a server that is broken
 *   for this message must not be asked for ever.
 * - Any other 4xx (blocked, declined, too many messages, suspended): a
 *   refusal. Never tried again on its own; the words go back to the person.
 *
 * ## Order
 *
 * One attempt at a time, oldest first. A message that waits holds back the
 * later ones of ITS conversation only. A refusal hands back the ones behind it
 * too, so a later sentence is never delivered without the one before it.
 */
import { ApiClientError, API_TIMEOUT_CODE, apiPost, isOfflineError } from '@/lib/api-client';
import { resolveWhoami } from '@/lib/offline/whoami';

/** Attempts with no clear answer before the person is asked. As on the iPhone. */
export const MAX_UNCLEAR = 5;
const PAUSE_STEP_MS = 5_000;
const PAUSE_MAX_MS = 30_000;

export interface OutgoingMessage {
    readonly key: string;
    /** Who wrote it. It is never sent for anybody else. */
    readonly userId: string;
    readonly conversationId: string;
    /** Who it is to, for the list of conversations. */
    readonly to: string;
    readonly body: string;
    readonly linkUrl?: string;
    readonly replyToMessageId?: string;
    readonly tenantSlug: string;
}

export type SendRefusal =
    /** The server's own sentence, in the reader's language, or null when it gave none. */
    | { readonly kind: 'refused'; readonly message: string | null }
    | { readonly kind: 'tooMany' }
    /** Not refused: `MAX_UNCLEAR` attempts and still no answer. */
    | { readonly kind: 'unclear' }
    /** Never tried: the message before it did not go. */
    | { readonly kind: 'behind' };

export interface WaitingMessage extends OutgoingMessage {
    readonly writtenAt: string;
    /** `sent` stays until the conversation shows the message itself. */
    readonly state: 'waiting' | 'sending' | 'failed' | 'sent';
    /** An attempt ended with no clear answer, so the message may have arrived. */
    readonly mayHaveArrived: boolean;
    readonly refusal: SendRefusal | null;
    /** Set once `sent`. */
    readonly messageId: string | null;
    /** The person pressed «Изтрий» and can still take it back. Neither shown nor sent. */
    readonly discarding: boolean;
}

interface Entry extends WaitingMessage {
    readonly tries: number;
    readonly unclear: number;
    readonly notBefore: number;
}

type Attempt =
    | { kind: 'sent'; messageId: string | null }
    | { kind: 'offline' }
    | { kind: 'unclear' }
    | {
        kind: 'refused';
        refusal: SendRefusal;
        /** The conversation is refused too, so the screen with the box is about to go. */
        closed?: boolean;
    };

const NOTHING: readonly WaitingMessage[] = [];
let entries: readonly Entry[] = [];
const listeners = new Set<() => void>();
/** Conversations on the screen, and what to do when a message of theirs went. */
const open = new Map<string, Set<() => void>>();

let draining = false;
let timer: ReturnType<typeof setTimeout> | null = null;
/** Raised when everything is dropped, so an attempt still in the air changes nothing. */
let generation = 0;

// ─── The list ───

function put(next: readonly Entry[]): void {
    entries = next;
    watchPage();
    listeners.forEach((listener) => listener());
}

const change = (key: string, by: Partial<Entry>) =>
    put(entries.map((e) => (e.key === key ? { ...e, ...by } : e)));

const remove = (key: string) => put(entries.filter((e) => e.key !== key));

export function subscribeWaiting(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** The same array until something changes, as `useSyncExternalStore` needs. */
export const waitingMessages = (): readonly WaitingMessage[] => entries;
export const waitingMessagesOnServer = (): readonly WaitingMessage[] => NOTHING;

/** On the screen or on its way, so the words exist nowhere but here. */
export const isUnsent = (m: WaitingMessage) => m.state !== 'sent' && !m.discarding;

// ─── What the page tells us ───

function askBeforeLeaving(event: BeforeUnloadEvent): void {
    event.preventDefault();
    // Safari and older Chromium ask only when this is set.
    event.returnValue = '';
}

const onOnline = () => {
    put(entries.map((e) => ({ ...e, notBefore: 0 })));
    void drain();
};
/** A phone stops the timers of a page in the background. */
const onVisible = () => {
    if (document.visibilityState === 'visible') void drain();
};
/** next-auth tells the other tabs of a sign-out by writing this key. */
const onStorage = (event: StorageEvent) => {
    if (event.key === 'nextauth.message' && /"trigger":"signout"/.test(event.newValue ?? '')) {
        dropWaitingMessages();
    }
};

let watching = false;
let asking = false;

function watchPage(): void {
    const watch = entries.length > 0;
    if (watch !== watching) {
        watching = watch;
        if (watch) {
            window.addEventListener('online', onOnline);
            window.addEventListener('storage', onStorage);
            document.addEventListener('visibilitychange', onVisible);
        } else {
            window.removeEventListener('online', onOnline);
            window.removeEventListener('storage', onStorage);
            document.removeEventListener('visibilitychange', onVisible);
        }
    }
    // Only while something would be lost: a `beforeunload` listener keeps the
    // browser from restoring the page instantly on Back.
    const ask = entries.some(isUnsent);
    if (ask !== asking) {
        asking = ask;
        if (ask) window.addEventListener('beforeunload', askBeforeLeaving);
        else window.removeEventListener('beforeunload', askBeforeLeaving);
    }
}

// ─── Sending ───

/** The codes whose words the server does not translate. */
const UNWORDED = new Set(['UNKNOWN', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST', 'VALIDATION_ERROR']);

async function attempt(m: OutgoingMessage): Promise<Attempt> {
    try {
        const sent = await apiPost<{ messageId?: string }>(
            `/api/social/conversations/${encodeURIComponent(m.conversationId)}/messages`,
            {
                body: m.body,
                idempotencyKey: m.key,
                // Absent keys stay absent rather than null: the schema strips
                // what it does not know, and a null would be dropped silently.
                ...(m.linkUrl ? { linkUrl: m.linkUrl } : {}),
                ...(m.replyToMessageId ? { replyToMessageId: m.replyToMessageId } : {}),
                tenantSlug: m.tenantSlug,
            },
        );
        return { kind: 'sent', messageId: sent?.messageId ?? null };
    } catch (err) {
        if (isOfflineError(err)) return { kind: 'offline' };
        if (
            !(err instanceof ApiClientError)
            || err.code === API_TIMEOUT_CODE
            || err.status >= 500
            // Two attempts at one key meeting each other, and a server that gave up waiting.
            || err.status === 409
            || err.status === 408
        ) {
            return { kind: 'unclear' };
        }
        if (err.status === 429) return { kind: 'refused', refusal: { kind: 'tooMany' } };
        return {
            kind: 'refused',
            // Blocked, declined, suspended or signed out: the page's next
            // read gets the same answer and takes the box off the screen.
            closed: [401, 403, 404].includes(err.status),
            refusal: { kind: 'refused', message: UNWORDED.has(err.code) ? null : err.message },
        };
    }
}

/** Write down what an attempt came to. A refusal is the caller's. */
function settle(key: string, result: Exclude<Attempt, { kind: 'refused' }>): void {
    const entry = entries.find((e) => e.key === key);
    if (!entry) return;
    if (result.kind === 'sent') {
        const shown = open.get(entry.conversationId);
        // Nobody is looking: the conversation is read again when it is opened.
        if (!shown || result.messageId === null) remove(key);
        else change(key, { state: 'sent', messageId: result.messageId });
        shown?.forEach((onSent) => onSent());
        return;
    }
    const tries = entry.tries + 1;
    const unclear = entry.unclear + (result.kind === 'unclear' ? 1 : 0);
    const mayHaveArrived = entry.mayHaveArrived || result.kind === 'unclear';
    if (unclear >= MAX_UNCLEAR) {
        handBack(entry, { kind: 'unclear' }, { tries, unclear, mayHaveArrived });
        return;
    }
    change(key, {
        state: 'waiting',
        tries,
        unclear,
        mayHaveArrived,
        notBefore: Date.now() + Math.min(PAUSE_STEP_MS * tries, PAUSE_MAX_MS),
    });
}

/** Give a message, and those waiting behind it in its conversation, back to the person. */
function handBack(entry: Entry, refusal: SendRefusal, by: Partial<Entry> = {}): void {
    put(entries.map((e) => {
        if (e.key === entry.key) return { ...e, ...by, state: 'failed' as const, refusal };
        if (e.conversationId !== entry.conversationId || e.state !== 'waiting') return e;
        return { ...e, state: 'failed' as const, refusal: { kind: 'behind' as const } };
    }));
}

/** The oldest message whose turn it is, and when the next turn is. */
function next(): { entry: Entry | null; at: number | null } {
    const held = new Set<string>();
    let at: number | null = null;
    for (const e of entries) {
        if (e.state === 'failed' || e.state === 'sent' || held.has(e.conversationId)) continue;
        if (e.state === 'waiting' && !e.discarding) {
            if (e.notBefore <= Date.now()) return { entry: e, at: null };
            at = Math.min(at ?? Infinity, e.notBefore);
        }
        held.add(e.conversationId);
    }
    return { entry: null, at };
}

async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    const mine = generation;
    try {
        for (;;) {
            if (timer) clearTimeout(timer);
            timer = null;
            const { entry, at } = next();
            if (!entry) {
                if (at !== null) timer = setTimeout(() => void drain(), Math.max(0, at - Date.now()));
                return;
            }

            // The page may outlive the session it was opened in, and the same
            // cookie jar may now be somebody else's. Asked before every
            // attempt made without a person pressing anything. The message
            // still reads as waiting meanwhile: with no signal this is as far
            // as it gets, and its buttons must not come and go every time.
            const who = await resolveWhoami();
            if (mine !== generation) return;
            // «Изтрий» may have been pressed while we asked.
            if (next().entry?.key !== entry.key) continue;
            if (who.kind === 'user' && who.userId !== entry.userId) {
                dropWaitingMessages();
                return;
            }
            if (who.kind === 'signed-out') {
                handBack(entry, { kind: 'refused', message: null });
                continue;
            }
            // Nobody answered, so nothing was sent either.
            if (who.kind === 'unknown') {
                settle(entry.key, { kind: 'offline' });
                continue;
            }
            change(entry.key, { state: 'sending' });
            const result = await attempt(entry);
            if (mine !== generation) return;
            if (result.kind === 'refused') handBack(entry, result.refusal);
            else settle(entry.key, result);
        }
    } finally {
        if (mine === generation) draining = false;
    }
}

/**
 * Send what the person has just written, or keep it.
 *
 * `kept` means the message is in the list now, so the box may be emptied.
 * `refused` means the server said no and the words are still the caller's.
 * When the screen they were on is gone (`stillHere` is false) or about to be
 * (`closed`), they are kept in the list instead, marked as not sent.
 */
export async function sendOrKeep(
    message: OutgoingMessage,
    stillHere: () => boolean,
): Promise<{ kind: 'sent' } | { kind: 'kept' } | { kind: 'refused'; refusal: SendRefusal }> {
    const behind = entries.some(
        (e) => e.conversationId === message.conversationId
            && (e.state === 'waiting' || e.state === 'sending') && !e.discarding,
    );
    const entry: Entry = {
        ...message,
        writtenAt: new Date().toISOString(),
        state: behind ? 'waiting' : 'sending',
        mayHaveArrived: false,
        refusal: null,
        messageId: null,
        discarding: false,
        tries: 0,
        unclear: 0,
        notBefore: 0,
    };
    put([...entries, entry]);
    if (behind) {
        void drain();
        return { kind: 'kept' };
    }

    const mine = generation;
    const result = await attempt(message);
    // Signed out meanwhile. Nothing is kept, and nobody is there to tell.
    if (mine !== generation) return { kind: 'kept' };
    if (result.kind === 'sent') {
        remove(message.key);
        // The caller reads the conversation again itself. Somebody who left
        // and came back has another screen open, which must be told.
        if (!stillHere()) open.get(message.conversationId)?.forEach((onSent) => onSent());
        void drain();
        return { kind: 'sent' };
    }
    if (result.kind === 'refused') {
        if (stillHere() && !result.closed) {
            remove(message.key);
            return result;
        }
        handBack(entry, result.refusal);
        return { kind: 'kept' };
    }
    settle(message.key, result);
    void drain();
    return { kind: 'kept' };
}

// ─── What the person does ───

/** «Изпрати отново», under the same key. */
export function retryWaiting(key: string): void {
    change(key, { state: 'waiting', refusal: null, unclear: 0, tries: 0, notBefore: 0 });
    void drain();
}

/** Take a message out of sight and out of the queue, while it can still be taken back. */
export function setDiscarding(key: string, discarding: boolean): void {
    change(key, { discarding });
    if (!discarding) void drain();
}

export function discardWaiting(key: string): void {
    remove(key);
    void drain();
}

/** The conversation shows these messages itself now. */
export function forgetShown(messageIds: ReadonlySet<string>): void {
    const left = entries.filter((e) => e.messageId === null || !messageIds.has(e.messageId));
    if (left.length !== entries.length) put(left);
}

/** Everything, at once: the person signed out, or somebody else is here now. */
export function dropWaitingMessages(): void {
    generation += 1;
    draining = false;
    if (timer) clearTimeout(timer);
    timer = null;
    if (entries.length > 0) put([]);
}

/**
 * A conversation is on the screen. `onSent` runs after a message of it went,
 * so the page can read the conversation again. The answer ends it.
 */
export function openWaiting(userId: string, conversationId: string, onSent: () => void): () => void {
    if (entries.some((e) => e.userId !== userId)) dropWaitingMessages();
    const here = open.get(conversationId) ?? new Set();
    here.add(onSent);
    open.set(conversationId, here);
    void drain();
    return () => {
        here.delete(onSent);
        if (here.size > 0) return;
        open.delete(conversationId);
        const left = entries.filter((e) => !(e.state === 'sent' && e.conversationId === conversationId));
        if (left.length !== entries.length) put(left);
    };
}
