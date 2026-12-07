/**
 * «Моите устройства» — `GET`/`DELETE /api/account/sessions` (#3271).
 *
 * The gap this closes: every other revocation path increments
 * `User.sessionVersion`, a single counter per person, so the smallest thing any
 * of them can revoke is "all of this person's sessions, in every farm" —
 * `revoke-current` included, despite its name. The remedy for a lost phone also
 * signed somebody out of the phone in their hand.
 *
 * Three properties are asserted here and each has a way of being silently lost:
 *
 *   1. the list is the CALLER's rows, never a parameter;
 *   2. the current session is marked, and marked NOWHERE when it is unknown —
 *      a wrong marker on a security screen is worse than no marker;
 *   3. a session that is not the caller's is INDISTINGUISHABLE from one that
 *      does not exist. Asserted as a COMPARISON — the same call twice, with
 *      every observable required to match — because "it was refused" is not
 *      the property. That is the P5.2b pattern, for the same reason: the id is
 *      one the caller did not choose, so a difference is an oracle.
 */
const getUserCtxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({
    __esModule: true,
    getUserCtx: (...a: unknown[]) => getUserCtxMock(...a),
}));

const listActiveSessionsForUserMock = jest.fn();
const revokeOwnSessionMock = jest.fn();
jest.mock('@/lib/security/session-tracker', () => ({
    __esModule: true,
    listActiveSessionsForUser: (...a: unknown[]) => listActiveSessionsForUserMock(...a),
    revokeOwnSession: (...a: unknown[]) => revokeOwnSessionMock(...a),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { NextRequest } from 'next/server';
import { DELETE, GET } from '@/app/api/account/sessions/route';

const ME = 'user-me';
const MY_SESSION = 'sess-this-device';
const OTHER_SESSION = 'sess-my-tablet';

function row(sessionId: string, over: Record<string, unknown> = {}) {
    return {
        sessionId,
        userId: ME,
        tenantId: 'tenant-1',
        ipAddress: '81.161.0.0',
        userAgent: 'Agrent/1.4 (iPhone; iOS 18.2)',
        createdAt: '2026-12-01T08:00:00.000Z',
        expiresAt: '2026-12-15T08:00:00.000Z',
        lastActiveAt: '2026-12-07T09:00:00.000Z',
        ...over,
    };
}

function getReq() {
    return new NextRequest('http://localhost/api/account/sessions');
}

function delReq(body: unknown) {
    return new NextRequest('http://localhost/api/account/sessions', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

beforeEach(() => {
    jest.clearAllMocks();
    getUserCtxMock.mockResolvedValue({ requestId: 'r1', userId: ME, email: 'me@example.test', userSessionId: MY_SESSION });
    listActiveSessionsForUserMock.mockResolvedValue([row(MY_SESSION), row(OTHER_SESSION)]);
    revokeOwnSessionMock.mockResolvedValue({ revoked: true, sessionId: OTHER_SESSION, userId: ME });
});

describe('GET — the caller’s own devices', () => {
    it('asks for the caller’s sessions and nobody else’s', async () => {
        const res = await GET(getReq(), undefined as never);
        expect(res.status).toBe(200);
        // One argument, and it is the authenticated user. There is no
        // parameter for whose sessions to list, which is what makes this
        // route safe without a permission.
        expect(listActiveSessionsForUserMock).toHaveBeenCalledWith(ME);
        expect(listActiveSessionsForUserMock).toHaveBeenCalledTimes(1);
    });

    it('IGNORES any attempt to name whose sessions to list', async () => {
        // A mutation that added `?userId=` as an override left every other
        // assertion in this file green, because they all grade the CALL SHAPE
        // on a request that carries no such parameter. The property is that no
        // parameter is honoured, so the request has to carry one.
        const req = new NextRequest(
            'http://localhost/api/account/sessions?userId=someone-else&targetUserId=someone-else',
        );
        await GET(req, undefined as never);
        expect(listActiveSessionsForUserMock).toHaveBeenCalledWith(ME);
        expect(listActiveSessionsForUserMock).not.toHaveBeenCalledWith('someone-else');
    });

    it('IGNORES a userId in a DELETE body', async () => {
        // Same axis on the write: the only id that may bound this call is the
        // session's.
        await DELETE(delReq({ sessionId: OTHER_SESSION, userId: 'someone-else' }), undefined as never);
        expect(revokeOwnSessionMock).toHaveBeenCalledWith(expect.objectContaining({ userId: ME }));
        expect(revokeOwnSessionMock).not.toHaveBeenCalledWith(
            expect.objectContaining({ userId: 'someone-else' }),
        );
    });

    it('marks exactly the session making the request', async () => {
        const body = await (await GET(getReq(), undefined as never)).json();
        expect(body.sessions.map((s: { sessionId: string; current: boolean }) => [s.sessionId, s.current])).toEqual([
            [MY_SESSION, true],
            [OTHER_SESSION, false],
        ]);
    });

    it('marks NO row when the session carries no id', async () => {
        // A pre-Epic-C.3 session or the legacy cookie. Marking the first row,
        // or defaulting to true, would point at the wrong device on a screen
        // whose whole job is telling devices apart.
        getUserCtxMock.mockResolvedValue({ requestId: 'r1', userId: ME, email: 'me@example.test' });
        const body = await (await GET(getReq(), undefined as never)).json();
        expect(body.sessions.every((s: { current: boolean }) => s.current === false)).toBe(true);
    });

    it('never returns a userId — the answer is about the caller, who knows who they are', async () => {
        const body = await (await GET(getReq(), undefined as never)).json();
        for (const session of body.sessions) {
            expect(session).not.toHaveProperty('userId');
            expect(Object.keys(session).sort()).toEqual(
                ['createdAt', 'current', 'expiresAt', 'ipAddress', 'lastActiveAt', 'sessionId', 'tenantId', 'userAgent'],
            );
        }
    });

    it('is no-store, so a signed-out device cannot reappear from a cache', async () => {
        expect((await GET(getReq(), undefined as never)).headers.get('Cache-Control')).toBe('no-store');
    });

    it('does nothing when the caller is refused', async () => {
        getUserCtxMock.mockRejectedValue(new Error('nope'));
        const res = await GET(getReq(), undefined as never);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(listActiveSessionsForUserMock).not.toHaveBeenCalled();
    });
});

describe('DELETE — sign out one device', () => {
    it('revokes the named session as the caller, and reports it', async () => {
        const res = await DELETE(delReq({ sessionId: OTHER_SESSION }), undefined as never);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ revoked: true, sessionId: OTHER_SESSION });
        expect(revokeOwnSessionMock).toHaveBeenCalledWith(
            // The userId comes from the SESSION, never from the body — a body
            // field would let one person revoke another's device.
            expect.objectContaining({ userId: ME, sessionId: OTHER_SESSION }),
        );
    });

    it('allows revoking the CURRENT session — that is signing out here', async () => {
        revokeOwnSessionMock.mockResolvedValue({ revoked: true, sessionId: MY_SESSION, userId: ME });
        const res = await DELETE(delReq({ sessionId: MY_SESSION }), undefined as never);
        expect(res.status).toBe(200);
        expect((await res.json()).revoked).toBe(true);
    });

    it('400s a body with no sessionId, with a CODE rather than prose', async () => {
        for (const body of [{}, { sessionId: '' }, 'not json'] as const) {
            const res = await DELETE(delReq(body), undefined as never);
            expect(res.status).toBe(400);
            expect((await res.json()).error.code).toBe('SESSION_ID_REQUIRED');
        }
        expect(revokeOwnSessionMock).not.toHaveBeenCalled();
    });

    it('answers a stranger’s session EXACTLY as a nonexistent one', async () => {
        // The property, as a comparison. A test asserting only "it was
        // refused" would pass while the two answers differed in a status, a
        // header or an echoed id — any of which is an oracle over every
        // session on the deployment.
        revokeOwnSessionMock.mockResolvedValue({ revoked: false, sessionId: null, userId: null });
        const notMine = await DELETE(delReq({ sessionId: 'sess-belongs-to-someone-else' }), undefined as never);
        const notReal = await DELETE(delReq({ sessionId: 'sess-never-existed' }), undefined as never);

        expect(notMine.status).toBe(notReal.status);
        expect(await notMine.json()).toEqual(await notReal.json());
        expect([...notMine.headers.keys()].sort()).toEqual([...notReal.headers.keys()].sort());
    });

    it('reports an ALREADY-revoked session of your own as not-revoked, WITH its id', async () => {
        // Not a refusal: idempotence. A retrying client must not be told it
        // failed when the device is in the state it asked for — and the echoed
        // id is what separates this from the two cases above.
        revokeOwnSessionMock.mockResolvedValue({ revoked: false, sessionId: OTHER_SESSION, userId: ME });
        expect(await (await DELETE(delReq({ sessionId: OTHER_SESSION }), undefined as never)).json()).toEqual({
            revoked: false,
            sessionId: OTHER_SESSION,
        });
    });
});
