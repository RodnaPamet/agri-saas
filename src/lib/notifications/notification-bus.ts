/**
 * Notification bus — Redis pub/sub across app and worker. P7.1 (#1990).
 *
 * Per-(tenant, user) pub/sub backing the SSE endpoint at
 * `src/app/api/notifications/stream/route.ts`. Subscribers register a
 * `send(event)` callback; publishers (the helpers in
 * `src/app-layer/notifications/` and several sweep jobs) fan events out to
 * every matching subscriber, now including subscribers in other processes.
 *
 * ## What this replaces, and why the seam was already here
 *
 * This was a module-level `Set<Subscriber>`, and its own docblock named the
 * limit: "a notification created on pod A won't push to a subscriber on pod
 * B... When cross-pod fanout becomes load-bearing, this module is the natural
 * seam to back with Redis pub/sub." It is load-bearing now, because the app
 * and `scripts/worker.ts` are separate processes: five of the eight publish
 * call sites are sweep jobs that run in the worker, so under the in-process
 * bus their events could never reach any browser at all.
 *
 * That is worth stating plainly: the old bus did not merely fail to scale
 * across pods, it dropped every event raised by a background job on a
 * single-VM deployment.
 *
 * ## IDs ONLY
 *
 * `NotificationEvent` carried `title`, `message`, `linkUrl` and `read`. It now
 * carries an id and nothing else, per the phase rule that payloads carry ids
 * and clients fetch bodies over REST with ETag (#1198).
 *
 * Three reasons, in order of how much they matter:
 *
 *   1. A broadcast channel carrying content is a channel whose contents are a
 *      question. An id is not sensitive on its own; a notification title can
 *      be.
 *   2. The row is authoritative and the event is a hint. Shipping content
 *      means a client can render a notification that was since edited or
 *      deleted, and there is no version to compare.
 *   3. `Last-Event-ID` replay (P7.2, #1991) has to re-send events after a
 *      reconnect. Replaying ids is cheap and idempotent; replaying bodies
 *      means deciding whether a body from five minutes ago is still true.
 *
 * This is safe to change now and would not have been at any other time: the
 * SSE channel is gated OFF (#1984 — the `notifications.sse` flag row does not
 * exist), so no client is receiving these events today.
 *
 * ## Channel per (tenant, user), not one channel plus a filter
 *
 * The old bus iterated every subscriber and compared ids. Keeping that shape
 * over Redis would mean every pod receiving every notification in the
 * deployment and discarding almost all of them — O(pods x events) delivered
 * to do O(1) useful work, and every pod seeing every tenant's traffic.
 *
 * `notif:<tenantId>:<userId>` lets Redis do the routing, so a process receives
 * only what its own subscribers asked for. The tenant id is in the channel
 * name rather than only the payload so that cross-tenant delivery is not
 * something a filter has to get right.
 *
 * ## One subscriber connection per process, reference-counted
 *
 * A Redis connection in subscriber mode cannot issue ordinary commands, so the
 * shared client from `getRedis()` cannot be used to subscribe — hence
 * `createRedisClient()`, which already exists for exactly this kind of extra
 * connection.
 *
 * One such connection is created lazily and shared, with a per-channel
 * reference count: the first subscriber on a channel issues SUBSCRIBE, the
 * last issues UNSUBSCRIBE. Without the count, two browser tabs for one user
 * would unsubscribe each other on the first disconnect.
 *
 * ## The fallback is EXPLICIT, because a silent one would be a lie
 *
 * `getRedis()` returns null when `REDIS_URL` is unset, which is the normal
 * case in unit tests. The bus then keeps the old in-process behaviour so tests
 * and a bare `next dev` work.
 *
 * It must never be silent in production. A deployment that lost Redis would
 * otherwise degrade to exactly the defect this PR exists to remove — worker
 * events reaching nobody — while every log line and every test stayed green.
 * So the mode is logged once on first use and exposed by
 * `getNotificationBusMode()` for health surfaces and tests to assert on.
 */
import { getRedis, createRedisClient } from '@/lib/redis';
import { logger } from '@/lib/observability/logger';
import { recordDeliveryLatency, type DeliveryKind } from '@/lib/slo/social-slo';
import type Redis from 'ioredis';

/**
 * Public event shape. IDs ONLY — see the docblock.
 *
 * `id` is the notification's row id OR its `dedupeKey`; the publishers choose,
 * and the bell treats either as the dedup handle. Deliberately not a union of
 * the two: a consumer that needed to tell them apart would be reconstructing
 * state the row already has.
 */
export interface NotificationEvent {
    id: string;
}

interface Subscriber {
    tenantId: string;
    userId: string;
    send: (event: NotificationEvent) => void;
}

/** A subscriber with no farm — see {@link subscribeToPersonEvents}. */
export interface PersonSubscriber {
    userId: string;
    send: (event: NotificationEvent) => void;
}

/**
 * What goes in a person-scoped frame's `tenantId`.
 *
 * The wire contract requires `tenantId` on EVERY kind and not optional,
 * because a phone belonging to several farms filters on it before refetching
 * and a field present on one kind and absent on another makes that filter
 * conditional on the kind. A direct message has no farm, so it carries this —
 * exactly as a `listing` frame carries its own sentinel.
 *
 * NOT a farm, NOT displayable, NOT a filter. It never reaches `channelFor`:
 * routing is by channel name, and the person channel is built from the user
 * id alone.
 */
export const PERSON_SCOPE_SENTINEL = 'person';

export type NotificationBusMode = 'redis' | 'in-process';

/** Subscribers held by THIS process, keyed by channel. */
const byChannel = new Map<string, Set<Subscriber>>();

let subscriberClient: Redis | null = null;
let modeLogged = false;

function channelFor(tenantId: string, userId: string): string {
    return `notif:${tenantId}:${userId}`;
}

/**
 * The PERSON channel — `notif:person:<userId>` (#2809).
 *
 * ## Why a second address rather than a nullable tenant
 *
 * A direct message has no tenant. P8.1's four DM tables carry none,
 * deliberately, because two people in a conversation may share no farm — so
 * `channelFor` has no tenant to be given, and passing a null through it would
 * produce `notif:null:<userId>`: a real channel name, silently shared by every
 * tenantless publisher, with nothing in the type saying so.
 *
 * Two distinct functions instead, for #1664's reason. `app.user_id` and
 * `app.actor_user_id` are two session variables that look alike and are keyed
 * differently, and reading the wrong one cost a silently unenforced block.
 * Addresses have the same hazard: `subscribeToPersonEvents` and
 * `subscribeToNotifications` cannot be confused at a call site, where
 * `subscribe({ tenantId: null, … })` could.
 *
 * ## The two namespaces are DISJOINT BY PREFIX, not merely improbable
 *
 * A person channel is `person:<userId>` — no `notif:` prefix — so no value of
 * `tenantId` can produce one. The first draft used `notif:person:<userId>`,
 * which a tenant whose id was literally `person` would collide with: unlikely,
 * since tenant ids are cuids, but the test asserting it could only say "zero
 * or one", which is vacuously true and therefore no test at all.
 *
 * Disjoint prefixes turn that into a real assertion — the impostor receives
 * NOTHING — and cost nothing to arrange.
 *
 * The alternatives, both rejected on #2809: publishing to every farm the
 * person belongs to delivers nothing to a person with no farm and three copies
 * to a person in three farms; and a sentinel tenant id in the CHANNEL puts a
 * fake tenant in the one place P8.1 spent a migration comment saying these
 * rows do not have one. (A sentinel in the FRAME's `tenantId` field is a
 * different matter — the wire contract requires that field on every kind, and
 * `listing` already carries one.)
 */
function channelForPerson(userId: string): string {
    return `${PERSON_CHANNEL_PREFIX}${userId}`;
}

/**
 * Exported so a test can assert the shape rather than restate it.
 *
 * Deliberately NOT prefixed `notif:` — see above. Every tenant channel starts
 * with that, so sharing the prefix is what made the two namespaces collidable.
 */
export const PERSON_CHANNEL_PREFIX = 'person:';

/**
 * The CHANNEL-ACTIVITY address — `channel-activity:<userId>` (#2987).
 *
 * ## Why a fourth address and not a field on the person event
 *
 * A channel mention and a direct message are both "something happened to you
 * personally", so the natural instinct is to reuse `person:<userId>` and add a
 * discriminator to the payload. That was the first design and it is worse.
 *
 * The person channel's wire payload is `{ id }` and nothing else — the
 * publisher writes `JSON.stringify({ id: event.id })` and the subscriber
 * REFUSES anything whose `id` is not a string, dropping the rest. Adding a
 * field means changing that format on both sides at once, and during a rolling
 * deploy the two sides are different versions: a new publisher's discriminator
 * reaches an old subscriber that drops it, and the event arrives labelled as a
 * DIRECT MESSAGE. A client would then try to open a conversation whose id is a
 * channel's.
 *
 * A separate address has no such window. An old process simply never
 * subscribes to it, so the event is not delivered rather than mislabelled —
 * and the client's REST refetch is the designed fallback for exactly that.
 *
 * It is also this file's own rule, stated for `subscribeToPersonEvents`: two
 * distinct functions rather than one with a parameter, because
 * `subscribeToChannelActivity` cannot be confused at a call site where a
 * `scope: 'channel'` argument could.
 *
 * ## The prefix is disjoint from both others, which is what makes it testable
 *
 * `notif:` for a farm, `person:` for a person, `channel-activity:` for channel
 * activity — and no value of `tenantId` or `userId` can produce one from
 * another, so the assertion is "the impostor receives NOTHING" rather than the
 * vacuous "zero or one". #2809 shipped `notif:person:<userId>` first and
 * corrected it for this reason.
 *
 * Spelled `channel-activity:` and not `channel:` because "channel" means three
 * things in this codebase — a Redis pub/sub channel, an SSE delivery channel,
 * and the product's «Канал» — and the one place they meet is this file.
 */
export const CHANNEL_ACTIVITY_PREFIX = 'channel-activity:';

function channelForChannelActivity(userId: string): string {
    return `${CHANNEL_ACTIVITY_PREFIX}${userId}`;
}

/**
 * Which backing the bus is using right now.
 *
 * Resolved per call rather than captured once: `REDIS_URL` is read through
 * `getRedis()`, and a module-level constant would freeze the answer for the
 * life of the process — the same reason `flagsForcedOff()` is read per call.
 */
export function getNotificationBusMode(): NotificationBusMode {
    return getRedis() ? 'redis' : 'in-process';
}

function logModeOnce(mode: NotificationBusMode): void {
    if (modeLogged) return;
    modeLogged = true;
    if (mode === 'redis') {
        logger.info('notification-bus.mode', { component: 'notification-bus', mode });
        return;
    }
    // WARN, not info. In production this means every event raised by the
    // worker reaches no browser, and the symptom is silence.
    logger.warn('notification-bus.in_process_fallback', {
        component: 'notification-bus',
        mode,
        reason: 'REDIS_URL absent — cross-process fanout is DISABLED',
    });
}

/** The lazily-created subscriber connection, or null without Redis. */
function ensureSubscriberClient(): Redis | null {
    if (subscriberClient) return subscriberClient;
    if (!getRedis()) return null;

    const client = createRedisClient();
    client.on('message', (channel: string, payload: string) => {
        const subs = byChannel.get(channel);
        if (!subs || subs.size === 0) return;

        let event: NotificationEvent;
        let occurredAtMs: number | undefined;
        try {
            const parsed = JSON.parse(payload) as unknown;
            if (
                typeof parsed !== 'object' ||
                parsed === null ||
                typeof (parsed as { id?: unknown }).id !== 'string'
            ) {
                throw new Error('payload is not { id: string }');
            }
            event = { id: (parsed as { id: string }).id };
            // P11.2 — the write's commit time, carried ONLY for the delivery
            // SLO and never forwarded: `send` still gets `{ id }`, so the
            // frame contract is untouched. A timestamp is not content.
            const at = (parsed as { at?: unknown }).at;
            if (typeof at === 'number') occurredAtMs = at;
        } catch {
            // A malformed payload is dropped rather than forwarded. The
            // client's recovery path is a refetch, and an event it cannot
            // parse would trigger that anyway — but forwarding junk into
            // `send` would also take out the subscribers that follow it.
            logger.warn('notification-bus.malformed_payload', {
                component: 'notification-bus',
            });
            return;
        }

        for (const sub of [...subs]) {
            try {
                sub.send(event);
            } catch {
                subs.delete(sub);
            }
        }

        // Once per message per process, and only past the `subs.size === 0`
        // return above: with nobody listening nothing was delivered, so there
        // is nothing to time. `farm` channels carry no `at` and are skipped.
        const kind = deliveryKindOf(channel);
        if (kind && occurredAtMs !== undefined) {
            recordDeliveryLatency(getRedis(), { path: 'realtime', kind, occurredAtMs });
        }
    });
    client.on('error', (err: Error) => {
        // Logged, never thrown: a subscriber connection error must not take
        // down a request. ioredis reconnects on its own and re-issues its
        // subscriptions.
        logger.error('notification-bus.subscriber_error', {
            component: 'notification-bus',
            error: err.message,
        });
    });

    subscriberClient = client;
    return client;
}

/**
 * Register a subscriber. Returns an unsubscribe function the caller MUST
 * invoke on disconnect — otherwise the per-channel set grows unboundedly
 * under tab churn, which is the leak P7.10's "10k connect/abort cycles leave
 * 0 subscribers" criterion exists to catch.
 */
export function subscribeToNotifications(sub: Subscriber): () => void {
    return subscribeToChannel(channelFor(sub.tenantId, sub.userId), sub);
}

/**
 * Register a subscriber for the caller's PERSON channel (#2809).
 *
 * The same contract as `subscribeToNotifications` — the returned function MUST
 * be invoked on disconnect — and the same per-channel bookkeeping, because
 * both go through `subscribeToChannel`. One implementation, two addresses: a
 * second copy is how a leak gets fixed on one path and not the other.
 */
export function subscribeToPersonEvents(sub: PersonSubscriber): () => void {
    // `tenantId` is filled with the sentinel the WIRE CONTRACT requires on
    // every frame. It is not a farm and is never used for routing — the
    // channel name is what routes — so it cannot reach `channelFor`.
    return subscribeToChannel(channelForPerson(sub.userId), {
        tenantId: PERSON_SCOPE_SENTINEL,
        userId: sub.userId,
        send: sub.send,
    });
}

/**
 * Register a subscriber for the caller's CHANNEL-ACTIVITY address (#2987).
 *
 * Same contract as its two siblings — the returned function MUST be invoked on
 * disconnect — and the same per-channel bookkeeping, because all three go
 * through `subscribeToChannel`. One implementation, three addresses: a second
 * copy is how a leak gets fixed on one path and not the others, which is what
 * P7.10's "10k connect/abort cycles leave 0 subscribers" criterion measures.
 */
export function subscribeToChannelActivity(sub: PersonSubscriber): () => void {
    // The sentinel again, for the reason `subscribeToPersonEvents` gives: the
    // wire contract requires `tenantId` on every frame and a channel has no
    // farm. It never reaches `channelFor` — routing is by channel name.
    return subscribeToChannel(channelForChannelActivity(sub.userId), {
        tenantId: PERSON_SCOPE_SENTINEL,
        userId: sub.userId,
        send: sub.send,
    });
}

function subscribeToChannel(channel: string, sub: Subscriber): () => void {
    const mode = getNotificationBusMode();
    logModeOnce(mode);

    let subs = byChannel.get(channel);
    if (!subs) {
        subs = new Set();
        byChannel.set(channel, subs);
    }
    subs.add(sub);

    // First subscriber on this channel in this process → SUBSCRIBE.
    if (subs.size === 1) {
        const client = ensureSubscriberClient();
        void client?.subscribe(channel).catch((err: Error) => {
            logger.error('notification-bus.subscribe_failed', {
                component: 'notification-bus',
                error: err.message,
            });
        });
    }

    let released = false;
    return () => {
        // Idempotent. The SSE route can reach cleanup from both an abort and a
        // stream cancel (#1984), and a second call must not decrement twice
        // and unsubscribe a channel another tab is still using.
        if (released) return;
        released = true;

        const current = byChannel.get(channel);
        if (!current) return;
        current.delete(sub);
        if (current.size > 0) return;

        byChannel.delete(channel);
        void subscriberClient?.unsubscribe(channel).catch(() => {
            // Nothing to do: the local set is already gone, so a failed
            // UNSUBSCRIBE costs a channel we ignore rather than a leak that
            // delivers.
        });
    };
}

/**
 * Publish one event to every subscriber of (tenantId, userId), in this process
 * and every other.
 *
 * ## Still `void`, deliberately
 *
 * Eight call sites invoke this without awaiting. Returning a promise would
 * turn each of them into a new unhandled-rejection path, and for no benefit:
 * the caller's row is already committed by the time this runs, so there is
 * nothing it could usefully do with a failure. A lost event degrades to the
 * bell's REST poll, which is the designed fallback.
 *
 * ## Published AFTER commit — a property of the callers, asserted separately
 *
 * No call site publishes inside a `$transaction` today (checked across all
 * eight). Published inside one, a rollback would emit an event for a
 * notification that does not exist, and the client would refetch and find
 * nothing. `tests/guards/notification-publish-after-commit.test.ts` holds that
 * property so it stays true by design rather than by luck.
 */
export function publishNotificationEvent(
    tenantId: string,
    userId: string,
    event: NotificationEvent,
): void {
    publishToChannel(channelFor(tenantId, userId), event);
}

/**
 * Publish one event to a PERSON, in this process and every other (#2809).
 *
 * `void` for the same reason as its sibling: the row is already committed by
 * the time this runs, so a caller has nothing useful to do with a failure, and
 * a lost event degrades to the client's REST refetch.
 *
 * **Call it AFTER the write commits.** `sendDirectMessage` uses a bare
 * `prisma.$transaction`, which opens no `db-context` scope — so `afterCommit`
 * there fires `void runEffect(...)` un-awaited rather than deferring, which is
 * #1619 verbatim. A directly-awaited call after the transaction resolves is
 * what actually orders it.
 */
export function publishPersonEvent(
    userId: string,
    event: NotificationEvent,
    occurredAt?: Date,
): void {
    publishToChannel(channelForPerson(userId), event, occurredAt);
}

/**
 * Tell one person that a channel they are in has activity FOR THEM (#2987).
 *
 * `void` for its siblings' reason: the post is committed by the time this
 * runs, so a caller has nothing useful to do with a failure, and a lost event
 * degrades to the client's REST refetch.
 *
 * **Call it AFTER the write commits.** `postToChannel` and `replyToPost` run
 * through `runInUserContext`, which DOES own an after-commit scope — unlike
 * `sendDirectMessage`'s bare `prisma.$transaction`, where `afterCommit` fires
 * un-awaited (#1619) — so the call sites queue this with `afterCommit` and it
 * drains after COMMIT.
 *
 * The event's `id` is the CHANNEL id, never the post id and never the body.
 * A client receiving a post id would still have to work out which channel to
 * put it in, and the feed read is keyed by channel — the same reasoning that
 * makes a `dm` frame carry its conversation. `ChannelPost.body` is plaintext
 * (P9.1, for search), which makes the "handle, never content" rule a choice
 * here rather than a consequence: a channel carrying prose would put it
 * through Redis and, via push, through APNs.
 */
export function publishChannelActivityEvent(
    userId: string,
    event: NotificationEvent,
    occurredAt?: Date,
): void {
    publishToChannel(channelForChannelActivity(userId), event, occurredAt);
}

/**
 * Which delivery SLO a channel's messages count toward (P11.2), or null for a
 * farm notification, which is not a social delivery.
 */
function deliveryKindOf(channel: string): DeliveryKind | null {
    if (channel.startsWith(PERSON_CHANNEL_PREFIX)) return 'dm';
    if (channel.startsWith(CHANNEL_ACTIVITY_PREFIX)) return 'channel';
    return null;
}

/**
 * `occurredAt` is the write's commit time, sent as `at` beside the id so the
 * RECEIVING process can time the delivery (P11.2). It is optional and absent
 * from every farm notification, whose payload stays exactly `{ id }`.
 */
function publishToChannel(channel: string, event: NotificationEvent, occurredAt?: Date): void {
    const mode = getNotificationBusMode();
    logModeOnce(mode);

    if (mode === 'in-process') {
        deliverLocally(channel, event);
        return;
    }

    // The ordinary client publishes; only the subscriber connection is in
    // subscriber mode and therefore unable to.
    const redis = getRedis();
    const wire = occurredAt
        ? { id: event.id, at: occurredAt.getTime() }
        : { id: event.id };
    void redis?.publish(channel, JSON.stringify(wire)).catch((err: Error) => {
        logger.error('notification-bus.publish_failed', {
            component: 'notification-bus',
            error: err.message,
        });
    });
}

/**
 * Deliver to this process's subscribers without going through Redis.
 *
 * Only the in-process fallback uses this. Under Redis the loopback arrives via
 * the subscriber connection like any other message, which is what keeps the
 * two paths from diverging: a local subscriber is not a special case.
 */
function deliverLocally(channel: string, event: NotificationEvent): void {
    const subs = byChannel.get(channel);
    if (!subs) return;
    for (const sub of [...subs]) {
        try {
            sub.send(event);
        } catch {
            subs.delete(sub);
        }
    }
}

/**
 * Test-only. Production subscribers come and go via the SSE route's lifetime.
 */
export function __resetNotificationBusForTests(): void {
    byChannel.clear();
    modeLogged = false;
    const client = subscriberClient;
    subscriberClient = null;
    if (client) void client.quit().catch(() => {});
}

/**
 * Diagnostic — subscribers held by THIS process.
 *
 * Process-local by definition, and the name says so: with Redis the
 * deployment-wide count is not knowable from here, and a function that implied
 * otherwise would be the more useful-sounding lie. P7.10's leak criterion is
 * about this number returning to zero.
 */
export function getNotificationSubscriberCount(): number {
    let total = 0;
    for (const subs of byChannel.values()) total += subs.size;
    return total;
}
