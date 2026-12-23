/**
 * Who may hold a decode slot, and for how long a request waits for one.
 */
import { NextRequest } from 'next/server';

import { withApiErrorHandling } from '@/lib/errors/api';
import { HEAVY_DECODE_SLOTS, HEAVY_DECODE_WAIT_MS, withHeavyDecodeSlot } from '@/lib/isolation/decode-slots';
import { runWithRequestContext } from '@/lib/observability/context';

jest.mock('@/lib/observability/logger', () => ({
    ...jest.requireActual('@/lib/observability/logger'),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), fatal: jest.fn() },
}));
const mockSocialOutcome = jest.fn();
jest.mock('@/lib/slo/social-slo', () => ({
    ...jest.requireActual('@/lib/slo/social-slo'),
    recordSocialApiOutcome: (...a: unknown[]) => mockSocialOutcome(...a),
}));
jest.mock('sharp', () => () => {
    throw new Error('not an image');
});

const as = <T>(userId: string | undefined, fn: () => Promise<T>, route = '/api/x') =>
    runWithRequestContext({ requestId: 'r', startTime: 0, route, userId }, fn);

/** A decode that runs until told to stop. */
function held(userId: string | undefined, log?: string[], name = String(userId)) {
    let finish!: () => void;
    const until = new Promise<void>((r) => { finish = r; });
    const done = as(userId, () => withHeavyDecodeSlot(async () => {
        log?.push(name);
        await until;
    }));
    return { finish, done };
}
const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('one person holds one slot, and somebody else is not kept waiting behind them', async () => {
    const log: string[] = [];
    const first = held('ana', log, 'ana-1');
    const second = held('ana', log, 'ana-2');
    const other = held('boris', log);
    await settle();
    // The control: two people DO decode side by side, so the pool is not one.
    expect(log).toEqual(['ana-1', 'boris']);
    expect(HEAVY_DECODE_SLOTS).toBe(2);

    first.finish();
    await settle();
    expect(log).toEqual(['ana-1', 'boris', 'ana-2']);
    second.finish();
    other.finish();
    await Promise.all([first.done, second.done, other.done]);
});

it('a waiting request is refused as busy at its deadline, and the pool is whole afterwards', async () => {
    const holders = [held('ana'), held('boris')];
    const waiter = as('vera', () => withHeavyDecodeSlot(async () => 'ran'));
    const refusal = expect(waiter).rejects.toMatchObject({ code: 'SERVER_BUSY', status: 503 });
    await jest.advanceTimersByTimeAsync(HEAVY_DECODE_WAIT_MS + 1);
    await refusal;

    holders.forEach((h) => h.finish());
    await Promise.all(holders.map((h) => h.done));
    // The abandoned place was removed: it did not swallow a slot.
    const after = [held('ana'), held('boris')];
    after.forEach((h) => h.finish());
    await Promise.all(after.map((h) => h.done));
});

it.each([
    ['wrapped in runJob', (fn: () => Promise<string>) => as('vera', fn, 'job:evidence-import')],
    ['with no context at all', (fn: () => Promise<string>) => fn()],
])('a background job %s waits past that deadline and then runs', async (_n, run) => {
    const holders = [held('ana'), held('boris')];
    const job = run(() => withHeavyDecodeSlot(async () => 'ran'));
    await jest.advanceTimersByTimeAsync(HEAVY_DECODE_WAIT_MS * 3);
    holders[0].finish();
    await expect(job).resolves.toBe('ran');
    holders[1].finish();
    await holders[1].done;
});

it('a request granted in time is not refused later by its own timer', async () => {
    const holders = [held('ana'), held('boris')];
    let finish!: () => void;
    const slow = as('vera', () => withHeavyDecodeSlot(() => new Promise<string>((r) => { finish = () => r('ran'); })));
    holders[0].finish();
    await settle();
    await jest.advanceTimersByTimeAsync(HEAVY_DECODE_WAIT_MS * 2);
    finish();
    await expect(slow).resolves.toBe('ran');
    holders[1].finish();
    await holders[1].done;
});

it.each([
    ['avatar', async (b: Buffer) => (await import('@/lib/account/avatar')).uploadOwnAvatar('vera', b), 'AVATAR_UNREADABLE'],
    ['farm logo', async (b: Buffer) => (await import('@/lib/farm-identity/farm-logo')).uploadFarmLogo('t', 's', b), 'FARM_LOGO_UNREADABLE'],
] as const)('a busy server is not reported as an unreadable %s', async (_n, upload, unreadable) => {
    process.env.AV_SCAN_MODE = 'disabled';
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
    // The control: with a slot free, these bytes ARE unreadable.
    await expect(as('vera', () => upload(jpeg) as Promise<unknown>)).rejects.toMatchObject({ code: unreadable });

    const holders = [held('ana'), held('boris')];
    const waiter = expect(as('vera', () => upload(jpeg) as Promise<unknown>)).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    await jest.advanceTimersByTimeAsync(HEAVY_DECODE_WAIT_MS + 1000);
    await waiter;
    holders.forEach((h) => h.finish());
    await Promise.all(holders.map((h) => h.done));
});

describe('over HTTP', () => {
    const call = (fail: () => Promise<never>) =>
        withApiErrorHandling(async () => fail(), { rateLimit: false })(
            new NextRequest('http://localhost/api/social/dm/photo', { method: 'POST' }),
            {} as never,
        );

    it('answers 503 with Retry-After, and is not counted as the service failing', async () => {
        mockSocialOutcome.mockClear();
        const { ServerBusyError } = await import('@/lib/errors/types');
        const res = await call(async () => { throw new ServerBusyError('busy', 15); });
        expect(res.status).toBe(503);
        expect(res.headers.get('Retry-After')).toBe('15');
        expect((await res.json()).error.code).toBe('SERVER_BUSY');
        expect(mockSocialOutcome).not.toHaveBeenCalled();

        // The control: an ordinary fault on the same route is counted.
        const fault = await call(async () => { throw new Error('boom'); });
        expect(fault.status).toBe(500);
        expect(fault.headers.get('Retry-After')).toBeNull();
        expect(mockSocialOutcome).toHaveBeenCalledTimes(1);
    });
});
