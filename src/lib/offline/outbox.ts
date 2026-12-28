/**
 * Offline outbox — the "queue" half of the operator PWA's queue-and-sync.
 *
 * When an operator marks a spray line in the field with no signal, the
 * mutation is appended here instead of being lost. On reconnect the
 * outbox is flushed (see `sync.ts`). Mutations are tiny JSON
 * (`PATCH …/parcels/:id { status }`), so a `localStorage`-backed store is
 * plenty — no IndexedDB needed until we queue photos (deferred).
 *
 * The store is an interface so the queue logic stays pure + unit-testable
 * (the in-memory store) and the browser binding is a thin adapter.
 */

import { IndexedDbOutboxStore, indexedDbAvailable } from './idb-outbox';
import { getCurrentUserId } from './current-user';

export type OutboxMethod = 'POST' | 'PATCH' | 'DELETE';

/**
 * Two item kinds share the ONE outbox store so they drain in a single FIFO
 * pass and the service worker reads a single object store:
 *   - `mutation` (default / legacy): a tiny JSON body — the original outbox.
 *   - `photo`: a multipart upload carrying the (already-downscaled) photo
 *     BYTES as a `Blob`. IndexedDB stores Blobs natively via structured
 *     clone — no base64 bloat — so the same record shape holds both. `body`
 *     is absent; the Blob is replayed as `FormData` (see `fetchSender` and
 *     the SW's `flushOutbox`, kept in lockstep).
 *
 * `kind` is OPTIONAL and absent means `mutation` — so records queued before
 * this change keep working, and the localStorage/in-memory stores (which
 * can't hold a Blob) are unaffected as long as they only ever carry
 * mutations.
 */
export type OutboxItemKind = 'mutation' | 'photo';

/**
 * Set when a replay came back 409 STALE_DATA — the row moved on while the edit
 * sat queued. The item is RETAINED in this "needs attention" state (never
 * dropped, never re-sent) until the operator resolves it (keep-mine /
 * take-server). `server` is the 409 body (the current server state).
 */
export interface OutboxConflict {
    status: number;
    server?: unknown;
}

interface OutboxItemBase {
    /** Client-generated id — also the idempotency handle on replay. */
    id: string;
    /** Tenant-scoped API path (already built via useTenantApiUrl). */
    url: string;
    method: OutboxMethod;
    /** Human label for the pending-sync UI ("Mark North 40 done"). */
    label: string;
    createdAt: number;
    attempts: number;
    /**
     * Retained but undeliverable until something outside this item changes.
     *
     * `auth` — the server refused the SESSION (401/403), not the work. A
     * revoked or expired session is a property of the session; deleting the
     * operator's marks because their password changed on another device
     * destroys field work that nothing can recover. `exhausted` — past
     * MAX_ATTEMPTS on genuine server-side transients. `refused` — the server
     * answered a terminal 4xx about the PAYLOAD (#923).
     *
     * `refused` replaces a deletion. The terminal-4xx arm used to call
     * `noteDelivered()` then `store.remove()` — the SAME two calls as the
     * success arm — so a destroyed compliance write and a delivered one left
     * an identical trace, and the receipt is precisely what stops the loss
     * detector reporting the removal. Only a `dropped` counter differed, and
     * nothing in `src/` reads it. That also contradicted this queue's own
     * rule, stated one paragraph down: a poison item is PARKED, never deleted.
     *
     * Blocked items are never sent and never dropped. They are surfaced so an
     * operator can act (sign in again, or read what was refused and discard
     * it), which is the only thing that can unblock them.
     */
    blocked?: 'auth' | 'exhausted' | 'refused';
    /**
     * The status that refused this write, kept alongside `blocked: 'refused'`.
     *
     * The client sees only a number and must not pretend otherwise: a 404 means
     * something the write names is gone (its parent record, or the product or
     * field of a new one), while a 400 means the payload was rejected and the work is NOT
     * on the server. Telling an operator "enter it again" for every 4xx is how
     * a fix for a silent loss becomes a duplicate compliance record.
     */
    refusedStatus?: number;
    /**
     * Optimistic-lock version the client saw when it queued this write, sent
     * back as `If-Match` on replay. The server 409s if the row moved on. Absent
     * for writes that don't participate in optimistic locking.
     */
    ifMatch?: number;
    /**
     * The user who queued this write.
     *
     * A replay uses `fetch`, which sends whatever session cookie is CURRENT —
     * not the one that queued the item. On a shared farm device that has two
     * consequences, and the second is the reason this field exists:
     *
     *   - same tenant, different operator: the write lands attributed to
     *     whoever happens to be signed in, in a hash-chained audit trail;
     *   - different tenant: the URL carries the original tenant's slug, the
     *     Edge answers 403, `flushOutbox` treats a terminal 4xx as
     *     undeliverable and REMOVES the item — silently, and invisibly to the
     *     loss detector, because the removal looks deliberate and the manifest
     *     is re-mirrored from the queue immediately after.
     *
     * Absent on items queued before this shipped; those keep their old
     * behaviour, since there is nothing to attribute them to.
     */
    queuedByUserId?: string;
    /** Present ⇒ a 409 conflict is awaiting operator resolution (not re-sent). */
    conflict?: OutboxConflict;
    /**
     * Opt-in: this write REPLACES any unsent queued write carrying the same
     * key (#934). Absent by default, which is the old append-everything
     * behaviour.
     *
     * See {@link SupersedeTarget} for why the key is caller-supplied and
     * closed rather than derived from url+method.
     */
    supersedes?: SupersedeTarget;
}

/**
 * The identity of the ROW a queued write is the latest state of.
 *
 * A closed union, and caller-supplied, because the obvious alternative is
 * unsafe: `url + method` collapses two DIFFERENT spray jobs into one.
 * `ParcelDetailSheet` POSTs creates to a collection URL
 * (`/locations/:id/operations`), so two jobs on the same location share
 * url+method exactly — superseding them would destroy a БАБХ compliance
 * record with no delivery receipt and no manifest gap, i.e. invisible to both
 * loss detectors. Meanwhile `POST /tasks/:id/status` would be perfectly safe
 * under the same rule. A rule that is right at one call site and destroys a
 * record at another is not a rule.
 *
 * So supersede is legal ONLY on a write whose body is the ABSOLUTE state of
 * one EXISTING row, and NEVER on a create. The closed template-literal union
 * is what stops a caller spelling a collection path: adding a member forces an
 * edit to this paragraph. Same idiom as {@link OutboxId} in #924 — make the
 * dangerous value untypable rather than documenting that it is dangerous.
 *
 * `journal-harvest:` is an edit of one entry that ALSO puts its harvest in
 * stock. It carries the entry's whole state as well, so it replaces a queued
 * `journal-entry:` edit of the same entry; otherwise the first to land raises
 * the version and the other is refused against the operator's own write. It has
 * a key of its own because the reverse would lose the lot: an ordinary later
 * edit does not carry the harvest, and replaces a queued one only once it has
 * taken the harvest over ({@link carryQueuedHarvest}). Two of these are the same
 * act filled in twice, which the server does once: the later figures are the
 * ones meant.
 *
 * It stays a plain string at rest, so IndexedDB and the localStorage store
 * round-trip it unchanged and `public/sw.js` needs no knowledge of it.
 */
export type SupersedeTarget =
    | `field-op-line:${string}`
    | `journal-entry:${string}`
    | `journal-harvest:${string}`;

const ENTRY_KEY = 'journal-entry:';
const HARVEST_KEY = 'journal-harvest:';

/**
 * What a 2xx has to SAY before this item counts as delivered (#1870).
 *
 * The outbox is generic: `res.ok` means "the server accepted it", and for every
 * write but one that is the same thing as "it is done". `POST
 * /journal/treatments` is the exception, because the write is RESUMABLE rather
 * than atomic — the per-parcel mark is what writes each ДНЕВНИК entry, so a
 * failure part-way answers 201 with fewer parcels recorded than were sent.
 * The outbox called that delivered and dropped the item, so a farmer who
 * ticked 12 parcels and had 5 marked got a folded row reading 5, seven real
 * applications missing from a regulated register, and no signal at all.
 *
 * iOS already resends under the same handle until the treatment reports
 * complete (agrent-ios #325). This is the web having the same behaviour.
 *
 * ## Why it is DATA and not a function
 *
 * An item is written to IndexedDB and replayed later — possibly on another
 * launch, and possibly by `public/sw.js` in a worker with no page at all. A
 * predicate closure cannot survive either. So the expectation is a
 * JSON-round-trippable literal, like every other field on an item, and each
 * drain evaluates it against the parsed response.
 *
 * `equals` is the count the CLIENT sent, because the 201 deliberately carries
 * no `complete` flag — that lives on `GET /journal/treatments/{handle}`, by
 * that schema's own decision — so completeness here is a comparison against
 * the request rather than a field to read.
 */
export interface CompletionExpectation {
    /** A top-level numeric field of the response body. */
    field: string;
    /** The value that means the server finished the whole request. */
    equals: number;
}

/**
 * Does this response mean the item is finished?
 *
 * No expectation → yes, which keeps every existing caller's behaviour exactly
 * as it was: a 2xx is delivery.
 *
 * An expectation that cannot be evaluated → **no**. An unreadable or
 * non-object body, a missing field, a non-number: all retain the item. That
 * direction is deliberate and it is the only safe one here — retaining costs a
 * duplicate request the `Idempotency-Key` already dedupes, while the other
 * direction drops field work that a compliance register is supposed to hold.
 * A guard pins it, because "treat an unparseable body as success" is the
 * tidying a future reader would reach for.
 */
export function responseSatisfiesExpectation(
    expectation: CompletionExpectation | undefined,
    body: unknown,
): boolean {
    if (expectation === undefined) return true;
    if (body === null || typeof body !== 'object') return false;
    const actual = (body as Record<string, unknown>)[expectation.field];
    return typeof actual === 'number' && actual === expectation.equals;
}

export interface MutationOutboxItem extends OutboxItemBase {
    kind?: 'mutation';
    body: unknown;
    /**
     * Absent unless the caller asked for one — see {@link CompletionExpectation}.
     * ABSENT rather than `undefined`, for the reason `attribution()` gives: the
     * row is read raw from IndexedDB by the service worker and
     * JSON-round-tripped by the localStorage store.
     */
    completeWhen?: CompletionExpectation;
}

export interface PhotoOutboxItem extends OutboxItemBase {
    kind: 'photo';
    /** Downscaled photo bytes — stored natively in IndexedDB. */
    blob: Blob;
    /** Multipart filename for the replayed upload. */
    fileName: string;
    /** MIME type of the blob (e.g. `image/jpeg`). */
    fileType: string;
}

export type OutboxItem = MutationOutboxItem | PhotoOutboxItem;

/** Narrow to the binary photo kind. */
export function isPhotoItem(item: OutboxItem): item is PhotoOutboxItem {
    return item.kind === 'photo';
}

/**
 * Upper bound on a QUEUED photo's compressed size. Photos are downscaled to
 * a few hundred KB before enqueue (see downscale-photo.ts); this cap is a
 * safety valve so a pathological blob (a downscale that failed open on a
 * huge original) can't wedge the queue or blow the IndexedDB quota. Enforced
 * at ENQUEUE — a rejected photo never enters the outbox.
 */
export const MAX_QUEUED_PHOTO_BYTES = 8 * 1024 * 1024;

/** Thrown by `enqueuePhoto` when a blob exceeds {@link MAX_QUEUED_PHOTO_BYTES}. */
export class PhotoTooLargeError extends Error {
    constructor(readonly size: number) {
        super(`Queued photo is ${size} bytes, over the ${MAX_QUEUED_PHOTO_BYTES}-byte cap`);
        this.name = 'PhotoTooLargeError';
    }
}

export interface OutboxStore {
    add(item: OutboxItem): Promise<void>;
    all(): Promise<OutboxItem[]>;
    update(item: OutboxItem): Promise<void>;
    remove(id: string): Promise<void>;
    /**
     * Optional durability signal: true when the backing store was destroyed
     * and rebuilt under this session (an eviction). Only the IndexedDB store
     * can observe this; the localStorage and in-memory stores omit it, and a
     * caller must treat "absent" as "cannot tell" rather than "did not
     * happen". See `IndexedDbOutboxStore.wasRecreated`.
     */
    wasRecreated?(): boolean;

    /**
     * Accept a recreation signal observed elsewhere (the service worker).
     * Optional: stores with no second opener have nothing to reconcile.
     */
    markRecreated?(): void;

    /**
     * Record that an item was removed DELIBERATELY, in the same transaction as
     * the removal. See `delivery-receipts.ts` — this is what lets the page tell
     * a drain apart from an eviction, including a drain the service worker did.
     */
    noteDelivered?(id: string): Promise<void>;

    /** Read and clear the delivery receipts. */
    takeDelivered?(): Promise<Array<{ id: string; at: number }>>;
}

export const OUTBOX_STORAGE_KEY = 'agri.offline.outbox.v1';

declare const OutboxIdBrand: unique symbol;

/**
 * An id that came from {@link newOutboxId}, and cannot be spelled by hand.
 *
 * The brand is load-bearing, not decoration. #924 lets a caller supply the id
 * so the FIRST attempt and its replays share one `Idempotency-Key`, and that
 * opens an injection channel into a store whose writes are UPSERTS:
 * `IndexedDbOutboxStore.add` is `put` on `keyPath: 'id'` (idb-outbox.ts), so
 * enqueueing an item whose id already exists OVERWRITES the queued write in
 * place — no exception, no receipt, no manifest gap, therefore invisible to
 * both loss detectors. A caller passing something derived (`task.id`, an entry
 * id) would destroy queued work on a path that looks like it succeeded.
 *
 * Branding makes that untypable: `enqueue(store, input, task.id)` no longer
 * compiles. `OutboxItemBase.id` stays a plain `string`, so reads, tests and
 * stored rows are unaffected.
 */
export type OutboxId = string & { readonly [OutboxIdBrand]: true };

/** Stable id without a uuid dep (crypto.randomUUID where available). */
export function newOutboxId(): OutboxId {
    try {
        if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID() as OutboxId;
    } catch {
        /* fall through */
    }
    return `ob_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}` as OutboxId;
}

/**
 * The headers every outbox-bound write carries — built in ONE place so a
 * sender cannot construct a request without deciding its idempotency handle.
 *
 * #924: `fetchSender` sent `Idempotency-Key` on every REPLAY while `submit`'s
 * first attempt sent none, so a response lost after the server committed
 * re-queued under a fresh id the server had never seen, and the write landed
 * TWICE. The header was correct in both replay senders and absent from the one
 * attempt that actually reaches the server first — which is why no guard
 * caught it: they were all pointed at the replay path.
 *
 * `photo: true` omits Content-Type deliberately — the runtime must set the
 * multipart boundary itself.
 */
export function outboxHeaders(opts: { id: string; photo?: boolean; ifMatch?: number }): Record<string, string> {
    if (opts.photo) return { 'Idempotency-Key': opts.id };
    return {
        'Content-Type': 'application/json',
        'Idempotency-Key': opts.id,
        ...(opts.ifMatch !== undefined ? { 'If-Match': String(opts.ifMatch) } : {}),
    };
}

/**
 * `localStorage`-backed store. Reads/writes the whole array each call —
 * fine for the handful of items a field session accumulates. Fails soft
 * (returns empty / no-ops) if storage is unavailable (private mode).
 */
export class LocalStorageOutboxStore implements OutboxStore {
    constructor(private readonly key: string = OUTBOX_STORAGE_KEY) {}

    private read(): OutboxItem[] {
        try {
            const raw = globalThis.localStorage?.getItem(this.key);
            return raw ? (JSON.parse(raw) as OutboxItem[]) : [];
        } catch {
            return [];
        }
    }
    private write(items: OutboxItem[]): void {
        try {
            globalThis.localStorage?.setItem(this.key, JSON.stringify(items));
        } catch {
            /* storage full / unavailable — drop silently */
        }
    }

    async add(item: OutboxItem): Promise<void> {
        const items = this.read();
        items.push(item);
        this.write(items);
    }
    async all(): Promise<OutboxItem[]> {
        return this.read().sort((a, b) => a.createdAt - b.createdAt);
    }
    async update(item: OutboxItem): Promise<void> {
        this.write(this.read().map((x) => (x.id === item.id ? item : x)));
    }
    async remove(id: string): Promise<void> {
        this.write(this.read().filter((x) => x.id !== id));
    }
}

/** In-memory store for tests (and SSR no-op safety). */
export class InMemoryOutboxStore implements OutboxStore {
    private items: OutboxItem[] = [];
    async add(item: OutboxItem): Promise<void> {
        this.items.push(item);
    }
    async all(): Promise<OutboxItem[]> {
        return [...this.items].sort((a, b) => a.createdAt - b.createdAt);
    }
    async update(item: OutboxItem): Promise<void> {
        this.items = this.items.map((x) => (x.id === item.id ? item : x));
    }
    async remove(id: string): Promise<void> {
        this.items = this.items.filter((x) => x.id !== id);
    }
}

export interface EnqueueInput {
    url: string;
    method: OutboxMethod;
    body: unknown;
    label: string;
    /** Optimistic-lock version to send as `If-Match` on replay (see OutboxItem). */
    ifMatch?: number;
    /** Replace any unsent queued write for this row — see {@link SupersedeTarget}. */
    supersedes?: SupersedeTarget;
    /** What a 2xx must say before this counts as delivered — see {@link CompletionExpectation}. */
    completeWhen?: CompletionExpectation;
    /**
     * Fields of an entry's edit the person left as the form showed them. The
     * form is filled from the entry the server knows, so for these a harvest
     * still in the queue is the later word. Read by {@link carryQueuedHarvest},
     * never stored.
     */
    untouched?: ReadonlyArray<'type' | 'status' | 'occurredAt'>;
    /** The form was told this entry's harvest is in stock, so none is carried. Never stored. */
    harvestMade?: boolean;
    /**
     * The answer to a write the server took AT ONCE and in full. Not called for
     * one that was queued, whose answer comes when no form is there to hear it.
     * Read only beside `completeWhen`, which is what reads the body. Never stored.
     */
    onDelivered?: (body: unknown) => void;
}

/**
 * The attribution stamp SHARED by every enqueue path.
 *
 * Returned as a spreadable object rather than a bare value so the field is
 * ABSENT — not `undefined` — when nobody is signed in: the record is read raw
 * from IndexedDB by `public/sw.js`, the localStorage store JSON-round-trips
 * it, and both read sites gate on PRESENCE
 * (`sync.ts` skip, `outbox-state.ts` foreign count).
 *
 * It lives in one place because #786 was exactly two item literals over the
 * same `OutboxItemBase` drifting apart: `enqueue` stamped, `enqueuePhoto`
 * never had, so every photo queued since the kind shipped replayed under
 * whoever was signed in at flush time — unskipped and uncounted. A third
 * enqueue path uses this helper, or it is the same bug again.
 */
function attribution(): { queuedByUserId?: string } {
    const queuedByUserId = getCurrentUserId();
    return queuedByUserId ? { queuedByUserId } : {};
}

/**
 * Append a mutation to the outbox; returns the created item.
 *
 * `id` defaults to a fresh mint, so every existing 2-argument call is
 * unchanged. `submit` passes one it minted BEFORE its first network attempt,
 * so the attempt that may already have reached the server and the replay that
 * follows it carry the SAME `Idempotency-Key` — see {@link OutboxId} for why
 * the parameter is branded rather than a plain string.
 */
export async function enqueue(
    store: OutboxStore,
    input: EnqueueInput,
    id: OutboxId = newOutboxId(),
): Promise<MutationOutboxItem> {
    const item: MutationOutboxItem = {
        id,
        url: input.url,
        method: input.method,
        body: input.body,
        label: input.label,
        createdAt: Date.now(),
        attempts: 0,
        ...attribution(),
        ...(input.ifMatch !== undefined ? { ifMatch: input.ifMatch } : {}),
        // ABSENT rather than `undefined`, for the reason `attribution()` gives:
        // the row is read raw from IndexedDB by the service worker and
        // JSON-round-tripped by the localStorage store.
        ...(input.supersedes ? { supersedes: input.supersedes } : {}),
        ...(input.completeWhen ? { completeWhen: input.completeWhen } : {}),
    };
    await store.add(item);
    return item;
}

/**
 * Remove any unsent queued write this one replaces (#934).
 *
 * The enqueue-side sibling of `parkIfStillQueued`: the re-read immediately
 * before the removal IS the guard, and the residual TOCTOU is the same one the
 * drain already accepts.
 *
 * WHY IT CANNOT DETECT AN IN-FLIGHT SEND, and why that is safe anyway.
 * `runExclusiveFlush` is module-scoped — it excludes a second mounted surface,
 * not the SERVICE WORKER, which drains the same IndexedDB with no lock the page
 * can read. So "the victim already reached the server" is never excludable.
 * The caller therefore ADDS the replacement before calling this, so a crash in
 * the window leaves a duplicate rather than a hole: a duplicate of an absolute
 * state write is the same state written twice, while a hole is lost work.
 *
 * The eligibility clauses are the whole safety argument:
 *   • `id !== keepId` — never delete the replacement itself.
 *   • `!i.conflict` — a parked 409 is awaiting an operator DECISION; deleting
 *     it silently answers that question for them.
 *   • `!i.blocked` — an auth/refused/exhausted park is a record of something
 *     that happened; #923 exists precisely to stop those disappearing.
 *   • not foreign — never touch another operator's queued work, the same
 *     predicate the drain skips on.
 *
 * THAT LAST CLAUSE USED TO FAIL OPEN, which is the opposite of what a guard
 * should do (#1005). It read:
 *
 *     !(owner && i.queuedByUserId && i.queuedByUserId !== owner)
 *
 * With `owner` null — `getCurrentUserId()` is fed from the server-rendered
 * layout, and `public/sw.js` replays that document from cache, so on a shared
 * phone it can be absent or be operator A's while B is signed in — the `owner
 * &&` short-circuits to falsy and `!(falsy)` is TRUE for every item. Every
 * foreign write became eligible for deletion at exactly the moment the code
 * could not tell whose it was.
 *
 * It now requires a KNOWN owner that matches. Unknown identity supersedes
 * nothing: a duplicate of an absolute-state write is the same state written
 * twice, while deleting a queued write destroys the only copy — the asymmetry
 * this function's own comment above is built on.
 */
export async function supersedeQueuedWrites(
    store: OutboxStore,
    key: SupersedeTarget,
    keepId: string,
): Promise<string[]> {
    const replaced = [key, ...(key.startsWith(HARVEST_KEY) ? [`${ENTRY_KEY}${key.slice(HARVEST_KEY.length)}`] : [])];
    const victims = (await store.all()).filter(
        (i) => i.supersedes !== undefined && replaced.includes(i.supersedes) && i.id !== keepId && isReplaceable(i),
    );
    for (const v of victims) await store.remove(v.id);
    return victims.map((v) => v.id);
}

/** Unsent, undecided, and this operator's: the clauses above. */
function isReplaceable(i: OutboxItem): boolean {
    const owner = getCurrentUserId();
    return (
        !i.conflict &&
        !i.blocked &&
        // FAIL CLOSED. An item is superseded only when this operator is
        // KNOWN to own it, or when it carries no attribution at all (a
        // legacy row, which both drains already treat as sendable). With
        // no known owner, nothing foreign is touched.
        (i.queuedByUserId === undefined || (owner !== null && i.queuedByUserId === owner))
    );
}

/**
 * An ordinary edit of an entry whose harvest is still waiting in the queue takes
 * that harvest over, and with it the key that replaces both.
 *
 * Sent as two writes they carry the same version, so the second to land is
 * refused against the operator's own first. The later form cannot show the
 * harvest: it is filled from the entry the server knows.
 *
 * What the person did not touch comes from the queued harvest too: the usual
 * harvest was PLANNED until the queued write, so the later form still says so.
 *
 * Only while the entry is then a finished harvest. An edit in which the person
 * said otherwise contradicts the harvest, and which is right is theirs to say.
 */
export async function carryQueuedHarvest(store: OutboxStore, input: EnqueueInput): Promise<EnqueueInput> {
    if (input.harvestMade) return input;
    const waiting = await queuedHarvestOf(store, input);
    const queued = waiting?.body as Record<string, unknown> | null | undefined;
    if (!waiting || !queued?.harvest) return input;
    const body = { ...(input.body as Record<string, unknown>) };
    for (const field of input.untouched ?? []) if (field in queued) body[field] = queued[field];
    if (body.type !== 'HARVEST' || body.status !== 'DONE') return input;
    return { ...input, body: { ...body, harvest: queued.harvest }, supersedes: waiting.supersedes };
}

/** This operator's harvest of the entry `input` edits, still waiting to be sent. */
export async function queuedHarvestOf(
    store: OutboxStore,
    input: EnqueueInput,
): Promise<MutationOutboxItem | undefined> {
    if (!input.supersedes?.startsWith(ENTRY_KEY)) return undefined;
    const key = `${HARVEST_KEY}${input.supersedes.slice(ENTRY_KEY.length)}`;
    const waiting = (await store.all()).filter((i) => i.supersedes === key && isReplaceable(i)).at(-1);
    return waiting && !isPhotoItem(waiting) ? waiting : undefined;
}

export interface EnqueuePhotoInput {
    /** Tenant-scoped multipart POST target (e.g. `/journal/:id/files`). */
    url: string;
    /** The already-downscaled photo bytes. */
    blob: Blob;
    /** Multipart filename. */
    fileName: string;
    /** MIME type of the blob. */
    fileType: string;
    label: string;
}

/**
 * Append a photo (binary) upload to the outbox; returns the created item.
 * Enforces {@link MAX_QUEUED_PHOTO_BYTES} at enqueue — a blob over the cap
 * throws {@link PhotoTooLargeError} and is NOT queued, so a huge photo can
 * never wedge the drain loop.
 */
/**
 * Deliberately takes NO supersede key. A photo POST is ADDITIVE: two queued
 * photos are two attachments, not two states of one row, so the absolute-state
 * contract that makes a supersede safe does not hold here.
 */
export async function enqueuePhoto(
    store: OutboxStore,
    input: EnqueuePhotoInput,
    id: OutboxId = newOutboxId(),
): Promise<PhotoOutboxItem> {
    if (input.blob.size > MAX_QUEUED_PHOTO_BYTES) {
        throw new PhotoTooLargeError(input.blob.size);
    }
    const item: PhotoOutboxItem = {
        id,
        kind: 'photo',
        url: input.url,
        method: 'POST',
        blob: input.blob,
        fileName: input.fileName,
        fileType: input.fileType,
        label: input.label,
        createdAt: Date.now(),
        attempts: 0,
        // Same binding as a mutation. A replay uses whatever session cookie is
        // CURRENT, so an unattributed photo lands as whoever is signed in at
        // flush time — and a photo is the artefact most likely to be queued
        // offline in the first place.
        ...attribution(),
    };
    await store.add(item);
    return item;
}

/** The default browser store (singleton). */
let browserStore: OutboxStore | null = null;
export function getOutboxStore(): OutboxStore {
    if (!browserStore) {
        // Prefer IndexedDB: it's the only queue the service worker can read
        // for Background Sync replay (localStorage is window-only). jsdom/SSR
        // have no IndexedDB, so those fall back to localStorage / in-memory —
        // keeping the rendered-test + SSR behaviour exactly as before.
        if (indexedDbAvailable()) {
            browserStore = new IndexedDbOutboxStore();
        } else if (typeof globalThis.localStorage !== 'undefined') {
            browserStore = new LocalStorageOutboxStore();
        } else {
            browserStore = new InMemoryOutboxStore();
        }
    }
    return browserStore;
}
