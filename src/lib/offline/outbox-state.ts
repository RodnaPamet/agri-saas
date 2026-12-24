/**
 * Outbox state — ONE truth about queued work, shared by every surface.
 *
 * ## Why this module exists
 *
 * `useOfflineSync` is mounted independently by five surfaces. Each instance
 * used to hold its own `pending` count and its own flush lock, which meant
 * two things went wrong at once: the count was only visible on the page that
 * happened to mount the hook (queue a journal entry, navigate to the map, and
 * the pending work vanishes from the screen while staying very much queued),
 * and two mounted instances could drain the queue concurrently because the
 * "already flushing" guard was per-instance.
 *
 * Module scope survives client-side navigation, so hoisting the counts, the
 * flush lock and the durability bookkeeping here fixes both. Hook instances
 * become subscribers to a single snapshot.
 *
 * ## The three states an operator must be able to tell apart
 *
 * Before this, there were two: "N queued" and everything else. Absence of a
 * count meant BOTH "delivered" and "the phone deleted it", which is precisely
 * the ambiguity that makes a lost-work bug invisible.
 *
 *   - `pending > 0`      → saved on this phone, NOT on the server.
 *   - `pending === 0`    → the server has it.
 *   - `lost !== null`    → work was queued and is gone. Sticky, survives
 *                          reload, and clears ONLY on an explicit
 *                          acknowledgement (see `durability.ts`).
 */
import { getCurrentUserId } from './current-user';
import {
    getOutboxStore,
    isPhotoItem,
    type OutboxItem,
    type OutboxStore,
} from './outbox';
import { takeDeliveryReceipts } from './delivery-receipts';
import {
    backgroundSyncPossible,
    forgetManifestEntries,
    readDurabilityVerdict,
    readLostWork,
    recordLostWork,
    reconcileManifest,
    requestPersistence,
    writeManifest,
    acknowledgeLostWork,
    type DurabilityVerdict,
    type LostWorkRecord,
    type ManifestEntry,
} from './durability';

/**
 * Queue size at which the app starts telling the operator to get to signal.
 *
 * Not a hard cap — refusing to queue work in a field with no signal would
 * lose the very thing the outbox exists to protect. It is the point at which
 * "you have unsent work" stops being routine: past this many items the queue
 * has been accumulating across sessions, and every extra hour is another
 * chance for the phone to evict it.
 */
export const QUEUE_WARNING_THRESHOLD = 15;

export interface OutboxSnapshot {
    /** Queued items still waiting to send — excludes parked conflicts. */
    pending: number;
    /** Subset of `pending` that are photo uploads. */
    pendingPhotos: number;
    /** Writes parked as 409 conflicts, awaiting operator resolution. */
    conflicts: OutboxItem[];
    /** Non-null when work was queued and then disappeared undelivered. */
    lost: LostWorkRecord | null;
    /** What `navigator.storage` last said about this origin. */
    durability: DurabilityVerdict | null;
    /** True when `pending` has passed {@link QUEUE_WARNING_THRESHOLD}. */
    queueGrowing: boolean;
    /**
     * Items queued on this device by a DIFFERENT operator. They are never
     * sent under the current session (wrong attribution, or a 403 that would
     * destroy them) and never dropped — so they must be VISIBLE, or they are
     * work that sits on a phone with nobody knowing it is there.
     */
    foreign: number;
    /**
     * Retained but undeliverable until something OUTSIDE the queue changes —
     * a refused session (401/403) or exhausted server-side retries (#761).
     *
     * These are a SUBSET of `pending`, not a sibling of it, and that is the
     * reason this field has to exist. `pending` alone says "waiting to send",
     * which an operator reads as "will go when I get signal". A blocked item
     * will never go, however long they stand in the yard, until they act. Two
     * populations behind one reassuring number is the same shape as the
     * evicted-queue problem the three-state UI was built for.
     */
    blocked: number;
    /**
     * The subset of `blocked` whose session was refused — the only one with an
     * operator action attached, and the action is "sign in again". Separated
     * from `exhausted` because that one resolves itself when the server does.
     */
    blockedAuth: number;
    /**
     * The subset of `blockedAuth` that signing in again will NOT resume: items
     * with no `queuedByUserId`, queued before attribution shipped.
     *
     * `unblockAuthParks` clears a park only for the verified owner, so these
     * stay parked however many times the operator signs in — unblocking them
     * would let an unattributed БАБХ record replay under whoever verified next,
     * permanently, into a hash-chained audit trail and a domain column.
     *
     * Counted separately because leaving work parked is only defensible if the
     * operator can SEE it. A number inside `blockedAuth` that never falls, with
     * no way to tell it apart from one that will, is the invisible-stall half
     * of the same one-way door.
     */
    blockedAuthUnclaimable: number;
    /**
     * Writes the server REFUSED with a terminal 4xx, parked rather than
     * destroyed (#923). Carried as the ITEMS, not a count, because the
     * operator has to be able to read what was refused before deciding — a
     * count alone would say "something you did failed" and name nothing.
     *
     * A subset of `blocked`, so it is already inside `pending`. Before #923
     * these were DELETED, with a delivery receipt written first, so a
     * destroyed compliance write and a delivered one were indistinguishable
     * and the loss detector was actively suppressed for them.
     */
    refused: OutboxItem[];
    /**
     * False when the queue could not be READ and there has never been a
     * successful read to fall back on (#936).
     *
     * `pending: 0` means two opposite things without it. The catch below holds
     * the last known snapshot rather than publishing a reassuring zero — right,
     * and on the FIRST refresh of a page load the last known snapshot IS
     * `EMPTY`, so it published exactly the zero it was written to prevent. The
     * sync bar then rendered `allOnServer` — the strongest of the three states
     * — about a queue it could not open at all.
     *
     * Reachable whenever IndexedDB will not open: a private window, a browser
     * blocking site data, a corrupted store, an upgrade that threw.
     */
    readable: boolean;
}

const EMPTY: OutboxSnapshot = {
    pending: 0,
    pendingPhotos: 0,
    readable: true,
    conflicts: [],
    refused: [],
    lost: null,
    durability: null,
    queueGrowing: false,
    foreign: 0,
    blocked: 0,
    blockedAuth: 0,
    blockedAuthUnclaimable: 0,
};

let snapshot: OutboxSnapshot = EMPTY;
/**
 * Has the queue EVER been read successfully in this page load?
 *
 * The discriminator between "read it, it is empty" and "never managed to read
 * it" — two states that produced an identical `pending: 0` before #936.
 */
let everRead = false;
const listeners = new Set<() => void>();

/** Startup reconciliation runs once per page load, before anything drains. */
let reconciled = false;
/** `persist()` is asked for once per page load, at first enqueue. */
let persistenceRequested = false;
/** Shared across every hook instance — two surfaces must not double-drain. */
let flushing = false;
/** Settles when the flush holding that lock ends. */
let flushEnded: Promise<void> = Promise.resolve();

function emit(next: OutboxSnapshot): void {
    snapshot = next;
    for (const listener of listeners) listener();
}

/** Subscribe to snapshot changes; returns the unsubscribe function. */
export function subscribeToOutbox(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/**
 * Current snapshot. Stable identity between changes, so it is safe as a
 * `useSyncExternalStore` getSnapshot.
 */
export function getOutboxSnapshot(): OutboxSnapshot {
    return snapshot;
}

/** SSR snapshot — the server has no queue and must render the empty state. */
export function getServerOutboxSnapshot(): OutboxSnapshot {
    return EMPTY;
}

function toManifestEntry(item: OutboxItem): ManifestEntry {
    return { id: item.id, label: item.label, createdAt: item.createdAt };
}

/** Queued on this device by somebody other than the signed-in person. */
export function isForeign(item: OutboxItem): boolean {
    const owner = getCurrentUserId();
    return Boolean(owner && item.queuedByUserId && item.queuedByUserId !== owner);
}

/**
 * Re-read the queue and republish the snapshot.
 *
 * Also the place both loss detectors run, because both need the queue as it
 * actually is right now:
 *
 *  - **In-session** (`store.wasRecreated()`): the database was destroyed
 *    while the app was open. Everything the manifest still lists is gone.
 *  - **Cross-session** (`reconcileManifest`): on the FIRST refresh of a page
 *    load, entries the manifest lists but the queue no longer holds went
 *    missing while the app was closed.
 */
export async function refreshOutboxState(
    store: OutboxStore = getOutboxStore(),
): Promise<OutboxSnapshot> {
    let all: OutboxItem[];
    try {
        all = await store.all();
        everRead = true;
    } catch {
        // A store that cannot be read is not a store that is empty. Hold the
        // last known snapshot rather than publishing a reassuring zero.
        //
        // Except on the FIRST refresh of a page load, where the last known
        // snapshot IS `EMPTY` — so holding it published the reassuring zero
        // this arm exists to prevent, and the bar claimed everything was on
        // the server about a queue it could not open (#936). With no
        // successful read to hold, say UNREADABLE rather than empty.
        if (!everRead) {
            emit({ ...EMPTY, readable: false, durability: readDurabilityVerdict() });
        }
        return snapshot;
    }

    // Items removed ON PURPOSE, by this page OR by the service worker, since
    // the last reconcile. Subtracting them is what lets a drain be told apart
    // from an eviction — the distinction the queue alone cannot make, because
    // a removal looks identical either way.
    const delivered = await takeDeliveryReceipts(store);
    if (delivered.length > 0) forgetManifestEntries(delivered);

    const queuedIds = all.map((i) => i.id);
    let lost = readLostWork();

    // In-session eviction: exact, and reported on every platform.
    if (store.wasRecreated?.()) {
        const missing = reconcileManifest(queuedIds, /* backgroundSyncPossible */ false);
        if (missing.length > 0) lost = recordLostWork(missing, 'storage-evicted');
    } else if (!reconciled) {
        // Cross-session: only meaningful where the service worker could not
        // have drained the queue behind our back. See `reconcileManifest`.
        const missing = reconcileManifest(queuedIds, backgroundSyncPossible());
        if (missing.length > 0) lost = recordLostWork(missing, 'queue-vanished-while-closed');
    }
    reconciled = true;

    // The manifest mirrors the queue, so anything removed on purpose leaves
    // it in the same pass and only an unexplained disappearance is left over.
    writeManifest(all.map(toManifestEntry));

    const live = all.filter((i) => !i.conflict && !isForeign(i));
    // Counted over `live`, so `blocked` is a strict subset of `pending` and the
    // two can be shown as "N waiting, of which M cannot move" rather than as
    // two numbers an operator has to reconcile.
    const blocked = live.filter((i) => i.blocked);
    emit({
        foreign: all.filter(isForeign).length,
        pending: live.length,
        pendingPhotos: live.filter(isPhotoItem).length,
        blocked: blocked.length,
        blockedAuth: blocked.filter((i) => i.blocked === 'auth').length,
        blockedAuthUnclaimable: blocked.filter((i) => i.blocked === 'auth' && !i.queuedByUserId).length,
        refused: blocked.filter((i) => i.blocked === 'refused'),
        readable: true,
        conflicts: all.filter((i) => i.conflict),
        lost,
        durability: readDurabilityVerdict(),
        queueGrowing: live.length >= QUEUE_WARNING_THRESHOLD,
    });
    return snapshot;
}

/**
 * Called right after an item is queued. Asks for persistent storage the first
 * time — this is the "meaningful engagement" moment `requestPersistence`
 * documents, and the only moment at which the request is self-explanatory.
 */
export async function noteWorkQueued(): Promise<void> {
    if (persistenceRequested) return;
    persistenceRequested = true;
    try {
        await requestPersistence();
    } catch {
        /* recorded as a refusal inside; never let it break queueing */
    }
    // Republish so the verdict reaches the UI on THIS queue, not the next
    // one — "the phone did not agree to keep this" is worth most at the
    // moment the operator has just saved something they cannot resend.
    emit({ ...snapshot, durability: readDurabilityVerdict() });
}

/**
 * Run a flush under the SHARED lock. Returns `null` when another surface is
 * already draining, so the caller can report "nothing to do" rather than
 * sending every queued item a second time.
 */
export async function runExclusiveFlush<T>(run: () => Promise<T>): Promise<T | null> {
    if (flushing) return null;
    flushing = true;
    let end!: () => void;
    flushEnded = new Promise((resolve) => (end = resolve));
    try {
        return await run();
    } finally {
        flushing = false;
        end();
    }
}

/**
 * Resolves once no flush holds the shared lock. For a caller that has to
 * report how the queue ended up: its own `flush()` returns at once, having
 * sent nothing, when another surface is already draining.
 */
export function whenFlushEnds(): Promise<void> {
    return flushEnded;
}

/**
 * The service worker drained the queue behind our back.
 *
 * `public/sw.js` posts `outbox-flushed` after every pass so an open page can
 * re-read the queue — its comment has said so since the worker was written,
 * while nothing on this side listened. Without it the count stays at whatever
 * the last page-side refresh saw, so the UI goes on reporting work as "saved
 * on this phone" after it has reached the server.
 *
 * Refresh only. This deliberately does NOT flush: the worker just did, and a
 * flush here would race the drain it is reporting.
 */
export async function noteOutboxDrainedElsewhere(
    store: OutboxStore = getOutboxStore(),
): Promise<OutboxSnapshot> {
    // Never let THIS be the first refresh of a page load.
    //
    // `refreshOutboxState` runs the cross-session detector on its first pass,
    // and where Background Sync is absent (iOS Safari, Firefox — where the
    // worker still drains, via the page's own `flush-outbox` nudge)
    // `reconcileManifest` reads every manifest gap as loss. A worker drain
    // produces exactly that gap: it removed items it DELIVERED, and being a
    // worker it cannot write localStorage, so it left no receipt. Running the
    // detector here would record a STICKY "unsent work was deleted" for work
    // that had just landed — additive, and clearing only on an explicit
    // operator acknowledgement, so a later success cannot undo it.
    //
    // NOTE: this used to return early when `!reconciled`, to stop the worker's
    // message being the pass that ran the cross-session detector. That deferred
    // the false positive rather than removing it — the manifest stayed stale,
    // and the NEXT tenant load reconciled it against an empty queue and wrote
    // exactly the sticky "your work was deleted" it was meant to prevent.
    //
    // Delivery receipts remove the ambiguity at its source, so this can now do
    // the straightforward thing.
    return refreshOutboxState(store);
}

/**
 * The service worker found the outbox database rebuilt underneath us.
 *
 * `indexedDB.open` cannot open without creating, so whichever of the two
 * openers reaches a destroyed database first consumes its one `upgradeneeded`
 * event. When that is the worker, this is how the signal crosses back to the
 * only side that can tell the operator. Kept here so the raw store stays
 * behind the single seam this module owns.
 */
export async function noteOutboxRecreatedElsewhere(
    store: OutboxStore = getOutboxStore(),
): Promise<OutboxSnapshot> {
    store.markRecreated?.();
    return refreshOutboxState(store);
}

/** Clear the lost-work record after the operator has actually seen it. */
export function acknowledgeLoss(): void {
    acknowledgeLostWork();
    emit({ ...snapshot, lost: null });
}

/** Test seam — resets module state between cases. */
export function __resetOutboxStateForTests(): void {
    snapshot = EMPTY;
    listeners.clear();
    reconciled = false;
    persistenceRequested = false;
    flushing = false;
    flushEnded = Promise.resolve();
}
