/**
 * The session door onto the global events catalogue — #3078.
 *
 * Four properties, and the second and third are the silent ones:
 *
 *   1. attribution comes from the SESSION (`{ kind: 'user', userId }`), and
 *   2. a body that supplies an actor cannot override it — asserting (1) alone
 *      would pass for a route that merely DEFAULTED the field;
 *   3. a non-platform tenant's ADMIN is refused with a 404 and the usecase is
 *      never reached. `admin.manage` is held by every farm's admin and
 *      `AgriEvent` has no tenant, so this is the gate that stops one farm
 *      putting an event in every farm's calendar. `assertPlatformSupport` is
 *      REAL here, driven by the real env read — a mocked gate would let the
 *      route drop the call and stay green;
 *   4. the keyed door still works and still attributes to the key generation.
 *
 * `requirePermission` is mocked to supply a ctx; whether the Edge lets either
 * transport reach the handler at all is `agri-events-console-edge.test.ts`.
 */
import type { NextRequest } from 'next/server';

let currentCtx: Record<string, unknown> = {};
const permissionKeys: string[] = [];
jest.mock('@/lib/security/permission-middleware', () => ({
    requirePermission:
        (key: string, handler: unknown) =>
        async (req: unknown, routeArgs: { params: unknown }) => {
            permissionKeys.push(key);
            const params = await routeArgs.params;
            return (handler as (r: unknown, a: unknown, c: unknown) => Promise<unknown>)(
                req,
                { ...routeArgs, params },
                currentCtx,
            );
        },
}));

// The real `env` is a Proxy with no own keys, so spreading it yields an empty
// object (CLAUDE.md, P5.8). Forward everything but the one key under test.
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        env: new Proxy(actual.env, {
            get: (target, prop) =>
                prop === 'PLATFORM_TENANT_SLUG' ? 'platform-hq' : Reflect.get(target, prop),
        }),
    };
});

const createAgriEvent = jest.fn();
const updateAgriEvent = jest.fn();
const deleteAgriEvent = jest.fn();
const listAgriEventsForConsole = jest.fn();
jest.mock('@/app-layer/usecases/agri-events', () => ({
    createAgriEvent: (...a: unknown[]) => createAgriEvent(...a),
    updateAgriEvent: (...a: unknown[]) => updateAgriEvent(...a),
    deleteAgriEvent: (...a: unknown[]) => deleteAgriEvent(...a),
    listAgriEventsForConsole: (...a: unknown[]) => listAgriEventsForConsole(...a),
}));

const platformKeyGate = jest.fn();
jest.mock('@/lib/auth/platform-key-gate', () => ({
    platformKeyGate: (...a: unknown[]) => platformKeyGate(...a),
}));

function makeReq(path: string, body?: unknown, method = 'GET', headers: Record<string, string> = {}): NextRequest {
    const url = new URL(`http://localhost:3000${path}`);
    return {
        method,
        headers: new Headers(headers),
        nextUrl: url,
        url: url.toString(),
        json: async () => {
            if (body === '<<not json>>') throw new SyntaxError('Unexpected token');
            return body;
        },
    } as unknown as NextRequest;
}

function ctxFor(tenantSlug: string, canAdmin = true) {
    return {
        userId: 'u-owner',
        tenantId: `t-${tenantSlug}`,
        tenantSlug,
        role: canAdmin ? 'ADMIN' : 'READER',
        requestId: 'req-1',
        permissions: { canAdmin },
    };
}

// Synthetic on purpose — the owner ruling forbids example event data that
// could render as the platform's own.
const SYNTHETIC = {
    title: 'TEST-ONLY synthetic event',
    category: 'fair',
    startsAt: '2099-01-02T07:00:00.000Z',
};

const listArgs = (slug: string) => ({ params: Promise.resolve({ tenantSlug: slug }) });
const itemArgs = (slug: string) => ({ params: Promise.resolve({ tenantSlug: slug, eventId: 'ev-1' }) });

beforeEach(() => {
    permissionKeys.length = 0;
    currentCtx = ctxFor('platform-hq');
    createAgriEvent.mockReset().mockResolvedValue({ id: 'ev-new' });
    updateAgriEvent.mockReset().mockResolvedValue({ id: 'ev-1' });
    deleteAgriEvent.mockReset().mockResolvedValue(undefined);
    listAgriEventsForConsole.mockReset().mockResolvedValue({ upcoming: [], past: [] });
    platformKeyGate.mockReset();
});

describe('POST /api/t/{slug}/admin/agri-events', () => {
    it('creates with the actor taken from the SESSION', async () => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await POST(
            makeReq('/api/t/platform-hq/admin/agri-events', SYNTHETIC, 'POST'),
            listArgs('platform-hq'),
        );

        expect(res.status).toBe(201);
        expect(await res.json()).toEqual({ id: 'ev-new' });
        expect(permissionKeys).toEqual(['admin.manage']);
        const [, by] = createAgriEvent.mock.calls[0]!;
        expect(by).toEqual({ actor: { kind: 'user', userId: 'u-owner' }, requestId: 'req-1' });
    });

    it('IGNORES an actor or reviewer the body supplies', async () => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        await POST(
            makeReq(
                '/api/t/platform-hq/admin/agri-events',
                { ...SYNTHETIC, actor: { kind: 'user', userId: 'someone-else' }, reviewedBy: 'x' },
                'POST',
            ),
            listArgs('platform-hq'),
        );

        const [input, by] = createAgriEvent.mock.calls[0]!;
        expect(by.actor).toEqual({ kind: 'user', userId: 'u-owner' });
        expect(input).not.toHaveProperty('actor');
        expect(input).not.toHaveProperty('reviewedBy');
    });

    it('REFUSES a non-platform tenant ADMIN with a 404, before the usecase', async () => {
        currentCtx = ctxFor('some-farm');
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await POST(
            makeReq('/api/t/some-farm/admin/agri-events', SYNTHETIC, 'POST'),
            listArgs('some-farm'),
        );

        // 404, not 403: from any other farm this console does not exist.
        expect(res.status).toBe(404);
        expect(createAgriEvent).not.toHaveBeenCalled();
        // The permission gate ran too — it is the audited floor, not the gate.
        expect(permissionKeys).toEqual(['admin.manage']);
    });

    it('the control: the SAME request on the platform tenant is admitted', async () => {
        // Without this, the 404 above is also what a route that refuses
        // everybody produces.
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await POST(
            makeReq('/api/t/platform-hq/admin/agri-events', SYNTHETIC, 'POST'),
            listArgs('platform-hq'),
        );
        expect(res.status).toBe(201);
    });

    it('a platform-tenant member who is not an admin gets the audited 403', async () => {
        currentCtx = ctxFor('platform-hq', false);
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await POST(
            makeReq('/api/t/platform-hq/admin/agri-events', SYNTHETIC, 'POST'),
            listArgs('platform-hq'),
        );
        expect(res.status).toBe(403);
        expect(createAgriEvent).not.toHaveBeenCalled();
    });

    it('answers a span that ends before it starts with its OWN code', async () => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await POST(
            makeReq(
                '/api/t/platform-hq/admin/agri-events',
                { ...SYNTHETIC, endsAt: '2099-01-01T07:00:00.000Z' },
                'POST',
            ),
            listArgs('platform-hq'),
        );
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(JSON.stringify(body)).toContain('AGRI_EVENT_ENDS_BEFORE_START');
        expect(createAgriEvent).not.toHaveBeenCalled();
    });

    it('refuses an http:// url — the field is https-only', async () => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await POST(
            makeReq('/api/t/platform-hq/admin/agri-events', { ...SYNTHETIC, url: 'http://example.test/' }, 'POST'),
            listArgs('platform-hq'),
        );
        expect(res.status).toBe(400);
        expect(JSON.stringify(await res.json())).toContain('INVALID_BODY');
    });

    it('refuses a body that is not JSON with a code, not a 500', async () => {
        const { POST } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await POST(
            makeReq('/api/t/platform-hq/admin/agri-events', '<<not json>>', 'POST'),
            listArgs('platform-hq'),
        );
        expect(res.status).toBe(400);
        expect(JSON.stringify(await res.json())).toContain('INVALID_JSON');
    });
});

describe('GET /api/t/{slug}/admin/agri-events', () => {
    it('returns the console list on the platform tenant', async () => {
        const { GET } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await GET(makeReq('/api/t/platform-hq/admin/agri-events'), listArgs('platform-hq'));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ upcoming: [], past: [] });
    });

    it('404s for any other tenant', async () => {
        currentCtx = ctxFor('some-farm');
        const { GET } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/route');
        const res = await GET(makeReq('/api/t/some-farm/admin/agri-events'), listArgs('some-farm'));
        expect(res.status).toBe(404);
        expect(listAgriEventsForConsole).not.toHaveBeenCalled();
    });
});

describe('PATCH / DELETE /api/t/{slug}/admin/agri-events/{eventId}', () => {
    it('PATCH passes the path id and the session actor', async () => {
        const { PATCH } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/[eventId]/route');
        const res = await PATCH(
            makeReq('/api/t/platform-hq/admin/agri-events/ev-1', { place: 'TEST-ONLY place' }, 'PATCH'),
            itemArgs('platform-hq'),
        );
        expect(res.status).toBe(200);
        expect(updateAgriEvent).toHaveBeenCalledWith(
            'ev-1',
            { place: 'TEST-ONLY place' },
            { actor: { kind: 'user', userId: 'u-owner' }, requestId: 'req-1' },
        );
    });

    it('DELETE answers 204 and attributes to the session', async () => {
        const { DELETE } = await import('@/app/api/t/[tenantSlug]/admin/agri-events/[eventId]/route');
        const res = await DELETE(
            makeReq('/api/t/platform-hq/admin/agri-events/ev-1', undefined, 'DELETE'),
            itemArgs('platform-hq'),
        );
        expect(res.status).toBe(204);
        expect(deleteAgriEvent).toHaveBeenCalledWith('ev-1', {
            actor: { kind: 'user', userId: 'u-owner' },
            requestId: 'req-1',
        });
    });

    it('both refuse a non-platform tenant ADMIN', async () => {
        currentCtx = ctxFor('some-farm');
        const mod = await import('@/app/api/t/[tenantSlug]/admin/agri-events/[eventId]/route');
        const p = await mod.PATCH(
            makeReq('/api/t/some-farm/admin/agri-events/ev-1', { place: 'x' }, 'PATCH'),
            itemArgs('some-farm'),
        );
        const d = await mod.DELETE(
            makeReq('/api/t/some-farm/admin/agri-events/ev-1', undefined, 'DELETE'),
            itemArgs('some-farm'),
        );
        expect([p.status, d.status]).toEqual([404, 404]);
        expect(updateAgriEvent).not.toHaveBeenCalled();
        expect(deleteAgriEvent).not.toHaveBeenCalled();
    });
});

describe('the keyed door keeps working', () => {
    it('POST /api/admin/agri-events attributes to the KEY generation', async () => {
        platformKeyGate.mockReturnValue({ ok: true, actor: { kind: 'platform-key', generation: 'current' } });
        const { POST } = await import('@/app/api/admin/agri-events/route');
        const res = await POST(
            makeReq('/api/admin/agri-events', SYNTHETIC, 'POST', { 'x-request-id': 'r-9' }),
            { params: Promise.resolve({}) } as never,
        );
        expect(res.status).toBe(201);
        const [, by] = createAgriEvent.mock.calls[0]!;
        expect(by.actor).toEqual({ kind: 'platform-key', generation: 'current' });
    });

    it('refuses without the key, never reaching the usecase', async () => {
        const { NextResponse } = await import('next/server');
        platformKeyGate.mockReturnValue({
            ok: false,
            response: NextResponse.json({ error: 'unauthorized' }, { status: 401 }),
        });
        const { POST } = await import('@/app/api/admin/agri-events/route');
        const res = await POST(makeReq('/api/admin/agri-events', SYNTHETIC, 'POST'), {
            params: Promise.resolve({}),
        } as never);
        expect(res.status).toBe(401);
        expect(createAgriEvent).not.toHaveBeenCalled();
    });
});
