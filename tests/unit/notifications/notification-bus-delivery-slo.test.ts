/**
 * P11.2 — the bus times social deliveries without changing what subscribers
 * receive.
 *
 * Four properties, each of which a plausible edit would break silently:
 *   - a person / channel-activity publish carries the commit time as `at`;
 *   - a FARM notification's payload stays exactly `{ id }`;
 *   - the receiving process records one sample per message, only when somebody
 *     is listening, under the right kind;
 *   - `send` still gets `{ id }` — `at` is never forwarded into a frame.
 */
type MessageHandler = (channel: string, payload: string) => void;

const publishMock = jest.fn();
let messageHandler: MessageHandler | null = null;
const recordDeliveryLatency = jest.fn();

jest.mock('@/lib/slo/social-slo', () => ({
    recordDeliveryLatency: (...a: unknown[]) => recordDeliveryLatency(...a),
}));
jest.mock('@/lib/redis', () => ({
    __esModule: true,
    getRedis: () => ({
        publish: (channel: string, payload: string) => {
            publishMock(channel, payload);
            messageHandler?.(channel, payload);
            return Promise.resolve(1);
        },
    }),
    createRedisClient: () => ({
        on: (event: string, cb: MessageHandler) => {
            if (event === 'message') messageHandler = cb;
        },
        subscribe: () => Promise.resolve(1),
        unsubscribe: () => Promise.resolve(1),
        quit: () => Promise.resolve(undefined),
    }),
}));
jest.mock('@/lib/observability/logger', () => ({
    __esModule: true,
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
    publishChannelActivityEvent,
    publishNotificationEvent,
    publishPersonEvent,
    subscribeToChannelActivity,
    subscribeToNotifications,
    subscribeToPersonEvents,
    __resetNotificationBusForTests,
    type NotificationEvent,
} from '@/lib/notifications/notification-bus';

const AT = new Date('2026-12-21T10:00:00.000Z');

beforeEach(() => {
    jest.clearAllMocks();
    messageHandler = null;
    __resetNotificationBusForTests();
});

describe('delivery timing on the bus', () => {
    it('a DM publish carries `at`, records a dm sample, and forwards only the id', () => {
        const received: NotificationEvent[] = [];
        subscribeToPersonEvents({ userId: 'u1', send: (e) => received.push(e) });

        publishPersonEvent('u1', { id: 'conv-1' }, AT);

        expect(JSON.parse(publishMock.mock.calls[0][1])).toEqual({ id: 'conv-1', at: AT.getTime() });
        expect(received).toEqual([{ id: 'conv-1' }]);
        expect(recordDeliveryLatency).toHaveBeenCalledTimes(1);
        expect(recordDeliveryLatency.mock.calls[0][1]).toEqual({
            path: 'realtime',
            kind: 'dm',
            occurredAtMs: AT.getTime(),
        });
    });

    it('a channel-activity publish records a channel sample', () => {
        subscribeToChannelActivity({ userId: 'u2', send: () => {} });
        publishChannelActivityEvent('u2', { id: 'ch-1' }, AT);
        expect(recordDeliveryLatency).toHaveBeenCalledTimes(1);
        expect(recordDeliveryLatency.mock.calls[0][1]).toMatchObject({ kind: 'channel' });
    });

    it('records nothing when nobody is listening — nothing was delivered', () => {
        publishPersonEvent('nobody', { id: 'conv-2' }, AT);
        expect(recordDeliveryLatency).not.toHaveBeenCalled();
    });

    it('one sample per message, however many tabs are open', () => {
        subscribeToPersonEvents({ userId: 'u3', send: () => {} });
        subscribeToPersonEvents({ userId: 'u3', send: () => {} });
        publishPersonEvent('u3', { id: 'conv-3' }, AT);
        expect(recordDeliveryLatency).toHaveBeenCalledTimes(1);
    });

    it('a farm notification stays exactly `{ id }` and is never sampled', () => {
        subscribeToNotifications({ tenantId: 't1', userId: 'u1', send: () => {} });
        publishNotificationEvent('t1', 'u1', { id: 'n-1' });
        expect(publishMock.mock.calls[0][1]).toBe(JSON.stringify({ id: 'n-1' }));
        expect(recordDeliveryLatency).not.toHaveBeenCalled();
    });

    it('a publish without a commit time is delivered and not sampled', () => {
        subscribeToPersonEvents({ userId: 'u4', send: () => {} });
        publishPersonEvent('u4', { id: 'conv-4' });
        expect(publishMock.mock.calls[0][1]).toBe(JSON.stringify({ id: 'conv-4' }));
        expect(recordDeliveryLatency).not.toHaveBeenCalled();
    });
});
