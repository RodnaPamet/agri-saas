/**
 * `GET /api/auth/terms` serves the SAME constant accept-terms compares against,
 * and sits where a held session can reach it.
 *
 * ## Why these two assertions and not a snapshot
 *
 * The value is a constant, so asserting it equals `'2026-10-07-draft'` would
 * pin the literal and fail on every legitimate terms bump — a test that has to
 * be edited whenever the thing it guards changes correctly is a test people
 * learn to update without reading. What must hold across a bump is that the
 * route and the acceptance gate read ONE constant, so this asserts the
 * identity rather than the value.
 *
 * The reachability half is the one that would actually break in production.
 * This route is useless unless a `termsPending` session can call it, and that
 * session is refused everywhere else by design — so the gate predicates are
 * asserted directly rather than trusted to a path convention.
 */
const mockAuth = jest.fn();
const mockFindUnique = jest.fn();
jest.mock('@/auth', () => ({ auth: () => mockAuth() }));
jest.mock('@/lib/auth/suspension', () => ({ isAccountSuspended: async () => true }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: { user: { findUnique: (...a: unknown[]) => mockFindUnique(...a) } },
}));
// Nothing is retired today, so the first draft is retired here, as after the launch move.
jest.mock('@/lib/legal/terms', () => {
    const actual = jest.requireActual('@/lib/legal/terms');
    return { ...actual, isTermsChange: (row: unknown) => actual.isTermsChange(row, ['2026-10-07-draft']) };
});

import { TERMS_VERSION } from '@/lib/legal/terms';
import { isTermsAllowedPath, isPublicPath } from '@/lib/auth/guard';
import { NextRequest } from 'next/server';

const PATH = '/api/auth/terms';

async function read(): Promise<{ status: number; body: { version: string; url: string; changed: boolean } }> {
    const { GET } = await import('@/app/api/auth/terms/route');
    const res = await GET(new NextRequest('http://localhost' + PATH) as never, {} as never);
    return { status: res.status, body: await res.json() };
}

beforeEach(() => {
    mockAuth.mockReset().mockResolvedValue(null);
    mockFindUnique.mockReset();
});

/** agrent-ios#904: why the terms are asked for again. */
describe('GET /api/auth/terms says whether the terms changed for the caller', () => {
    const signedIn = (acceptedTermsAt: Date | null, acceptedTermsVersion: string | null) => {
        mockAuth.mockResolvedValue({ user: { id: 'u1' } });
        mockFindUnique.mockResolvedValue({ acceptedTermsAt, acceptedTermsVersion });
    };
    const day = new Date('2026-11-01T00:00:00Z');

    // The caller is suspended in every case here, and is answered all the same.
    it.each([
        ['accepted a retired version', () => signedIn(day, '2026-10-07-draft'), true],
        ['accepted before versions were kept', () => signedIn(day, null), true],
        ['accepted the current one', () => signedIn(day, TERMS_VERSION), false],
        ['never accepted', () => signedIn(null, null), false],
    ])('%s', async (_who, given, changed) => {
        given();
        expect(await read()).toEqual({ status: 200, body: { version: TERMS_VERSION, url: '/terms', changed } });
    });

    it('an anonymous reader and a session that cannot be read still get the version', async () => {
        expect((await read()).body).toMatchObject({ version: TERMS_VERSION, changed: false });
        expect(mockFindUnique).not.toHaveBeenCalled();
        mockAuth.mockRejectedValue(new Error('broken token'));
        expect(await read()).toMatchObject({ status: 200, body: { version: TERMS_VERSION, changed: false } });
    });

    it('a failed read says nothing of a change', async () => {
        mockAuth.mockResolvedValue({ user: { id: 'u1' } });
        mockFindUnique.mockRejectedValue(new Error('db down'));
        expect(await read()).toMatchObject({ status: 200, body: { changed: false } });
    });
});

describe('GET /api/auth/terms', () => {
    it('serves the same constant the acceptance gate compares against', async () => {
        const { GET } = await import('@/app/api/auth/terms/route');
        // A NextRequest, not a plain Request: `withApiErrorHandling` reads
        // `req.nextUrl.pathname` to label its metrics, so a bare Request
        // throws inside the wrapper before the handler is reached.
        const res = await GET(new NextRequest('http://localhost' + PATH) as never, {} as never);
        const body = (await res.json()) as { version: string; url: string };

        // The identity, not the literal: a terms bump must not need this edited.
        expect(body.version).toBe(TERMS_VERSION);
        expect(body.url).toBe('/terms');
    });

    it('is reachable by a termsPending session — the one that must reach it', () => {
        // Without this the endpoint is unreachable by its only real caller, and
        // the failure is a 403 on the call that would release the session.
        expect(isTermsAllowedPath(PATH)).toBe(true);
    });

    it('is reachable anonymously, because the document is public', () => {
        expect(isPublicPath(PATH)).toBe(true);
    });

    it('control: the gate predicates can say NO', () => {
        // Otherwise the two assertions above pass against predicates that
        // return true for everything, which is the shape where a reachability
        // test proves nothing.
        expect(isTermsAllowedPath('/api/t/acme/tasks')).toBe(false);
        expect(isPublicPath('/api/t/acme/tasks')).toBe(false);
    });
});
