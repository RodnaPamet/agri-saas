/**
 * The `person-push-send` EXECUTOR feeds the push half of the P11.2 delivery
 * SLO, and forwards every field of its payload.
 *
 * ## What this closes
 *
 * The executor copied the payload into `runPersonPushSend` field by field,
 * and the copy lacked `occurredAt`. `runPersonPushSend` records a delivery
 * sample only when `occurredAt` is present, so the push half of
 * `SOCIAL_SLO.delivery` had never had a sample. `/api/readyz` reported it as
 * `insufficient`, and the launch rollback reads that same evaluation.
 * `tests/unit/jobs/person-push-send.test.ts` was green throughout, because it
 * calls `runPersonPushSend` directly and never goes through the executor.
 *
 * So this suite goes through `executorRegistry.execute`, which is the path
 * the worker takes, and reads the sample out of a Redis rather than spying on
 * the recorder.
 *
 * ## The other half: no field can be dropped again
 *
 * The executor now passes the payload whole. `KeysEqual` below holds the job's
 * payload type and the function's input type to the same keys at COMPILE time
 * (this file is in `tsconfig.json`'s `include`), so a field added to one and
 * not the other fails the typecheck. The executing test then sends a payload
 * with every field set and asserts the function received all of it.
 */
import RedisMock from 'ioredis-mock';

const mockRedis = new RedisMock();
jest.mock('@/lib/redis', () => ({
    __esModule: true,
    getRedis: () => mockRedis,
}));

const webPush = jest.fn();
const heldRows = jest.fn();
let preferenceRows: Array<{ delivery: string }> = [];
jest.mock('@/lib/db/rls-middleware', () => ({
    __esModule: true,
    runWithoutRls: (_opts: { reason: string }, cb: (db: unknown) => unknown) =>
        cb({
            userNotificationPreference: { findMany: async () => preferenceRows },
            pushSubscription: {
                findMany: async () => [
                    { platform: 'WEB', deviceToken: null, endpoint: 'https://push.example/a' },
                ],
            },
            personPushDeferral: { createMany: (a: unknown) => heldRows(a) },
        }),
}));
jest.mock('@/app-layer/jobs/queue', () => ({
    __esModule: true,
    enqueue: async () => undefined,
}));
jest.mock('@/app-layer/usecases/my-farms', () => ({
    __esModule: true,
    listMyFarms: async () => [{ slug: 'zk-pobeda' }],
}));
// The send-time recheck (#3793) reads the database; its own suite is
// `tests/integration/person-push-recheck`.
jest.mock('@/app-layer/notifications/push-recheck', () => ({
    __esModule: true,
    recheckPushItems: async (_id: string, items: unknown[]) => ({
        kept: items, dropped: {}, acceptedConversationIds: new Set(),
    }),
}));
jest.mock('@/lib/notifications/web-push', () => ({
    __esModule: true,
    sendWebPushToPerson: (...a: unknown[]) => webPush(...a),
}));
jest.mock('@/lib/notifications/apns', () => ({
    __esModule: true,
    sendApnsToPerson: async () => ({ sent: 0, retryable: 0 }),
}));

import { executorRegistry } from '@/app-layer/jobs/executor-registry';
import type { PersonPushSendInput } from '@/app-layer/jobs/person-push-send';
import type { PersonPushSendPayload } from '@/app-layer/jobs/types';
import { DELIVERY_KEY } from '@/lib/slo/social-slo';

/** True only when A and B have exactly the same keys. */
type KeysEqual<A, B> = [keyof A] extends [keyof B]
    ? [keyof B] extends [keyof A] ? true : false
    : false;
// A COMPILE-TIME check: a field on the payload type that the function does
// not take (or the reverse) makes this `false`, and `true` no longer assigns.
const inputMatchesPayload: KeysEqual<PersonPushSendInput, PersonPushSendPayload> = true;

/** 12:00 Sofia — outside quiet hours. */
const AWAKE = new Date('2026-11-13T10:00:00Z');
/** 23:30 Sofia — inside them. */
const ASLEEP = new Date('2026-11-13T21:30:00Z');

function at(when: Date): void {
    jest.useFakeTimers({ now: when, doNotFake: ['nextTick', 'setImmediate'] });
}

/** Every field the payload type declares, set — so nothing can go missing. */
function fullPayload(occurredAt: Date): Required<PersonPushSendPayload> {
    return { ...ordinaryPayload(occurredAt), isDigest: true, throttled: true, trailing: true };
}

/** An ordinary push: neither held by the 30 s throttle nor its trailing send. */
function ordinaryPayload(
    occurredAt: Date,
): Required<Omit<PersonPushSendPayload, 'throttled' | 'trailing'>> {
    return {
        recipientUserId: 'u-recipient',
        title: 'Споменаха Ви',
        body: 'Някой Ви спомена в «Пшеница».',
        farmRelativePath: '/channels/ch-1/posts/p-1',
        collapseKey: 'channel-ch-1-mention',
        subject: { kind: 'CHANNEL_MENTION', channelId: 'ch-1', postId: 'p-1' },
        occurredAt: occurredAt.toISOString(),
        isDigest: false,
    };
}

/** The recorder's pipeline is fire-and-forget; let it land. */
async function samples(): Promise<string[]> {
    await new Promise((r) => setImmediate(r));
    return mockRedis.zrange(DELIVERY_KEY, 0, -1);
}

beforeEach(async () => {
    await mockRedis.flushall();
    webPush.mockReset();
    webPush.mockResolvedValue({ sent: 1, retryable: 0 });
    heldRows.mockReset();
    heldRows.mockResolvedValue({ count: 1 });
    preferenceRows = [];
});

afterEach(() => {
    jest.useRealTimers();
});

describe('person-push-send executor → the delivery SLO', () => {
    it('the payload type and the input type have the same keys', () => {
        expect(inputMatchesPayload).toBe(true);
    });

    it('a DELIVERED push writes exactly one push sample, timed from commit', async () => {
        at(AWAKE);
        const result = await executorRegistry.execute(
            'person-push-send',
            ordinaryPayload(new Date(AWAKE.getTime() - 1200)),
        );
        expect(result.success).toBe(true);
        expect(webPush).toHaveBeenCalledTimes(1);

        const got = await samples();
        expect(got).toHaveLength(1);
        // member = `${ms}|${path}|${kind}|${now}|${random}`
        const [ms, path, kind] = got[0]!.split('|');
        expect(path).toBe('push');
        expect(kind).toBe('channel');
        expect(Number(ms)).toBe(1200);
    });

    it('a push HELD by quiet hours writes none — a deliberate delay is not latency', async () => {
        at(ASLEEP);
        const result = await executorRegistry.execute(
            'person-push-send',
            ordinaryPayload(new Date(ASLEEP.getTime() - 1200)),
        );
        expect(result.success).toBe(true);
        // CONTROL: it was held, not lost.
        expect(heldRows).toHaveBeenCalledTimes(1);
        expect(webPush).not.toHaveBeenCalled();
        expect(await samples()).toEqual([]);
    });

    it('a push that reached no device writes none — a failure is not a slow success', async () => {
        at(AWAKE);
        webPush.mockResolvedValue({ sent: 0, retryable: 1 });
        await executorRegistry.execute(
            'person-push-send',
            ordinaryPayload(new Date(AWAKE.getTime() - 1200)),
        );
        expect(await samples()).toEqual([]);
    });

    it('a THROTTLED push is not sent by day and writes none', async () => {
        at(AWAKE);
        const result = await executorRegistry.execute('person-push-send', {
            ...ordinaryPayload(new Date(AWAKE.getTime() - 1200)),
            throttled: true,
        });
        expect(result.success).toBe(true);
        expect(webPush).not.toHaveBeenCalled();
        expect(await samples()).toEqual([]);
    });

    it('a TRAILING push is sent and writes none, even with a commit time', async () => {
        at(AWAKE);
        await executorRegistry.execute('person-push-send', {
            ...ordinaryPayload(new Date(AWAKE.getTime() - 30_000)),
            trailing: true,
        });
        expect(webPush).toHaveBeenCalledTimes(1);
        expect(await samples()).toEqual([]);
    });

    it('a payload with no occurredAt (the previous image, mid-deploy) still sends, unsampled', async () => {
        at(AWAKE);
        const { occurredAt: _omitted, ...old } = ordinaryPayload(AWAKE);
        void _omitted;
        await executorRegistry.execute('person-push-send', old);
        expect(webPush).toHaveBeenCalledTimes(1);
        expect(await samples()).toEqual([]);
    });
});

describe('person-push-send executor forwards the WHOLE payload', () => {
    it('every field reaches runPersonPushSend', async () => {
        at(AWAKE);
        const mod = await import('@/app-layer/jobs/person-push-send');
        const spy = jest.spyOn(mod, 'runPersonPushSend');
        try {
            const payload = fullPayload(AWAKE);
            await executorRegistry.execute('person-push-send', payload);
            expect(spy).toHaveBeenCalledTimes(1);
            expect(spy.mock.calls[0]![0]).toEqual(payload);
        } finally {
            spy.mockRestore();
        }
    });
});
