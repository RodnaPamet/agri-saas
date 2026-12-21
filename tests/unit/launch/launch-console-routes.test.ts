/**
 * The launch console routes (P11.8), driven as handlers: the platform-key gate
 * on every method, Edge reachability, a mode with no default, attribution
 * from the gate (never the body), and the manual rollback's mail.
 */
import type { NextRequest } from 'next/server';
import { isPublicPath } from '@/lib/auth/guard';

const HEADER = 'x-platform-admin-key';
const REAL_KEY = 'p'.repeat(48); // pragma: allowlist secret -- test fixture, never a real credential

const openLaunch = jest.fn();
const rollbackLaunch = jest.fn();
const readLaunchState = jest.fn();
const notify = jest.fn();
const guardStatus = jest.fn();

function makeReq(init: { method?: string; key?: string; body?: unknown; path?: string } = {}): NextRequest {
    const headers = new Headers();
    if (init.key !== undefined) headers.set(HEADER, init.key);
    const url = new URL(`http://localhost:3000${init.path ?? '/api/admin/launch'}`);
    return {
        method: init.method ?? 'GET',
        headers,
        nextUrl: url,
        url: url.toString(),
        json: async () => init.body,
    } as unknown as NextRequest;
}

type Handler = (req: NextRequest) => Promise<Response>;

function load(key: string | undefined): { console: { GET: Handler; POST: Handler }; rollback: { POST: Handler } } {
    jest.resetModules();
    jest.doMock('@/env', () => ({
        env: { PLATFORM_ADMIN_API_KEY: key, PLATFORM_ADMIN_API_KEY_PREVIOUS: undefined },
    }));
    jest.doMock('@/app-layer/usecases/launch', () => ({ openLaunch, rollbackLaunch, readLaunchState }));
    jest.doMock('@/app-layer/usecases/launch-notify', () => ({ notifyLaunchRollback: notify }));
    jest.doMock('@/app-layer/jobs/launch-rollback-guard', () => ({ readLaunchGuardStatus: guardStatus }));
    return {
        console: require('@/app/api/admin/launch/route'),
        rollback: require('@/app/api/admin/launch/rollback/route'),
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    openLaunch.mockResolvedValue({ state: 'open', mode: 'rehearsal', openedAt: 'x', snapshot: [] });
    rollbackLaunch.mockResolvedValue({ rolledBack: true, mode: 'rehearsal', restored: [] });
    readLaunchState.mockResolvedValue({ state: 'closed', lastRolledBackAt: null });
    guardStatus.mockResolvedValue({ mode: 'enforce', streak: 0, tripAfterReadings: 2, verdict: {} });
    notify.mockResolvedValue({ sent: 2 });
});

describe('reachable at the Edge, and not widened', () => {
    it('both paths bypass the session gate', () => {
        expect(isPublicPath('/api/admin/launch')).toBe(true);
        expect(isPublicPath('/api/admin/launch/rollback')).toBe(true);
    });
    it('a neighbouring path stays closed', () => {
        expect(isPublicPath('/api/admin/launchpad')).toBe(false);
        expect(isPublicPath('/api/admin/launch-report')).toBe(false);
        expect(isPublicPath('/api/admin/diagnostics')).toBe(false);
    });
});

describe('the gate covers every method', () => {
    it('503 with no key configured, and nothing runs', async () => {
        const { console: c, rollback: r } = load(undefined);
        for (const res of [
            await c.GET(makeReq({ key: REAL_KEY })),
            await c.POST(makeReq({ method: 'POST', key: REAL_KEY, body: { mode: 'rehearsal' } })),
            await r.POST(makeReq({ method: 'POST', key: REAL_KEY, body: { reason: 'x' }, path: '/api/admin/launch/rollback' })),
        ]) expect(res.status).toBe(503);
        expect(openLaunch).not.toHaveBeenCalled();
        expect(rollbackLaunch).not.toHaveBeenCalled();
    });

    it.each([['missing', undefined], ['wrong', 'q'.repeat(48)]])('401 on a %s key', async (_l, key) => {
        const { console: c, rollback: r } = load(REAL_KEY);
        for (const res of [
            await c.GET(makeReq({ key })),
            await c.POST(makeReq({ method: 'POST', key, body: { mode: 'launch' } })),
            await r.POST(makeReq({ method: 'POST', key, body: { reason: 'x' }, path: '/api/admin/launch/rollback' })),
        ]) expect(res.status).toBe(401);
        expect(openLaunch).not.toHaveBeenCalled();
        expect(rollbackLaunch).not.toHaveBeenCalled();
    });
});

describe('open', () => {
    it('has NO default mode: absent or unknown is a 400 and opens nothing', async () => {
        const { console: c } = load(REAL_KEY);
        for (const body of [{}, { mode: 'Launch' }, { mode: 'all' }]) {
            const res = await c.POST(makeReq({ method: 'POST', key: REAL_KEY, body }));
            expect(res.status).toBe(400);
        }
        expect(openLaunch).not.toHaveBeenCalled();
    });

    it('attributes to the key generation, never to the body', async () => {
        const { console: c } = load(REAL_KEY);
        const res = await c.POST(
            makeReq({ method: 'POST', key: REAL_KEY, body: { mode: 'rehearsal', actor: 'the-minister' } }),
        );
        expect(res.status).toBe(201);
        expect(openLaunch).toHaveBeenCalledWith({ mode: 'rehearsal', actor: 'platform-key:current' });
    });

    it('GET reports the state and the guard status', async () => {
        const { console: c } = load(REAL_KEY);
        const res = await c.GET(makeReq({ key: REAL_KEY }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            launch: { state: 'closed', lastRolledBackAt: null },
            guard: { mode: 'enforce', streak: 0, tripAfterReadings: 2, verdict: {} },
        });
    });
});

describe('manual rollback', () => {
    const path = '/api/admin/launch/rollback';

    it('requires a reason', async () => {
        const { rollback: r } = load(REAL_KEY);
        expect((await r.POST(makeReq({ method: 'POST', key: REAL_KEY, body: { reason: '  ' }, path }))).status).toBe(400);
        expect(rollbackLaunch).not.toHaveBeenCalled();
    });

    it('restores, then mails staff as a MANUAL close', async () => {
        const { rollback: r } = load(REAL_KEY);
        const res = await r.POST(makeReq({ method: 'POST', key: REAL_KEY, body: { reason: 'rehearsal' }, path }));
        expect(res.status).toBe(200);
        expect(rollbackLaunch).toHaveBeenCalledWith({ reason: 'rehearsal', actor: 'platform-key:current' });
        expect(notify).toHaveBeenCalledWith({ kind: 'manual', reason: 'rehearsal', mode: 'rehearsal' });
        expect((await res.json()).notified).toBe(2);
    });

    it('nothing open: 200, no mail', async () => {
        rollbackLaunch.mockResolvedValue({ rolledBack: false, reason: 'not_open' });
        const { rollback: r } = load(REAL_KEY);
        const res = await r.POST(makeReq({ method: 'POST', key: REAL_KEY, body: { reason: 'x' }, path }));
        expect(res.status).toBe(200);
        expect(notify).not.toHaveBeenCalled();
    });
});

describe('the console GET limits itself (P11.9)', () => {
    it('answers 429 once API_READ_LIMIT is spent', async () => {
        const { console: c } = load(REAL_KEY);
        const { API_READ_LIMIT } = require('@/lib/security/rate-limit');
        let last = 0;
        for (let i = 0; i < API_READ_LIMIT.maxAttempts; i++) {
            last = (await c.GET(makeReq({ key: REAL_KEY }))).status;
        }
        expect(last).toBe(200);
        const over = await c.GET(makeReq({ key: REAL_KEY }));
        expect(over.status).toBe(429);
        expect(readLaunchState).toHaveBeenCalledTimes(API_READ_LIMIT.maxAttempts);
    });
});
