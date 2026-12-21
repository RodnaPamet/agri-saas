/**
 * `POST /api/auth/confirm-age` — the way OUT of the age hold (OD33).
 *
 * The accept-terms route's properties, for the same reasons: it needs a
 * session; `ageConfirmed` is checked for IDENTITY with `true`, so a client
 * that never rendered the control cannot satisfy it; the write is scoped to
 * the session user; and it is idempotent and never re-stamps, because the
 * timestamp is the record of WHEN the person declared.
 */
const mockAuth = jest.fn();
jest.mock('@/auth', () => ({ auth: (...a: unknown[]) => mockAuth(...a) }));

const mockUpdateMany = jest.fn();
// `findUnique` for `authRefusingSuspended` (#1652), which reads `suspendedAt`
// and fails CLOSED on a missing method.
const mockFindUnique = jest.fn();
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        user: {
            updateMany: (...a: unknown[]) => mockUpdateMany(...a),
            findUnique: (...a: unknown[]) => mockFindUnique(...a),
        },
    },
}));

import { NextRequest } from 'next/server';

import { POST } from '@/app/api/auth/confirm-age/route';

function post(body: unknown): Promise<Response> {
    const req = new NextRequest('http://localhost/api/auth/confirm-age', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return POST(req as never, {} as never);
}

beforeEach(() => {
    jest.clearAllMocks();
    mockFindUnique.mockResolvedValue({ suspendedAt: null });
    mockAuth.mockResolvedValue({ user: { id: 'user-1' } });
    mockUpdateMany.mockResolvedValue({ count: 1 });
});

describe('it needs a session', () => {
    it('401s with no session, and writes nothing', async () => {
        mockAuth.mockResolvedValue(null);
        const res = await post({ ageConfirmed: true });
        expect(res.status).toBe(401);
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });

    it('a suspended account cannot record it', async () => {
        mockFindUnique.mockResolvedValue({ suspendedAt: new Date() });
        const res = await post({ ageConfirmed: true });
        expect(res.status).toBe(403);
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });
});

describe('the declaration is checked for identity, not truthiness', () => {
    it('records a literal true for the SESSION user, conditional on NULL', async () => {
        const res = await post({ ageConfirmed: true, userId: 'someone-else' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(mockUpdateMany).toHaveBeenCalledTimes(1);
        const args = mockUpdateMany.mock.calls[0][0];
        expect(args.where).toEqual({ id: 'user-1', ageConfirmedAt: null });
        expect(args.data.ageConfirmedAt).toBeInstanceOf(Date);
        // A declaration, not a verification: nothing else is written.
        expect(Object.keys(args.data)).toEqual(['ageConfirmedAt']);
    });

    it.each([false, 'yes', 1, {}, [], null, undefined])('refuses %p and writes nothing', async (value) => {
        const res = await post({ ageConfirmed: value });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'age_not_confirmed' });
        expect(mockUpdateMany).not.toHaveBeenCalled();
    });

    it('a body that is not JSON is refused, not a 500', async () => {
        const req = new NextRequest('http://localhost/api/auth/confirm-age', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: 'not json',
        });
        const res = await POST(req as never, {} as never);
        expect(res.status).toBe(400);
    });
});

describe('it is idempotent and does not re-stamp', () => {
    it('a replay that matches no row still returns 200', async () => {
        mockUpdateMany.mockResolvedValue({ count: 0 });
        const res = await post({ ageConfirmed: true });
        expect(res.status).toBe(200);
    });
});
