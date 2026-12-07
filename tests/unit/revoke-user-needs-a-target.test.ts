/**
 * `POST /security/sessions/revoke-user` refuses a request with no target
 * (#3419) — and the point of this file is that NOTHING executed that refusal
 * before it.
 *
 * ## The issue, and why it was wrong
 *
 * #3419 said omitting `targetUserId` "silently revokes the CALLER and reports
 * success". It does not: the route throws `badRequest('targetUserId is
 * required')`. I filed that issue from a NOTE in #3271 without running the
 * route, which is the premise-checking rule this repo keeps relearning.
 *
 * What WAS true is worse in a quieter way. Three artefacts around the route all
 * described the dangerous behaviour as real:
 *
 *   · the schema: `targetUserId: z.string().cuid().optional()` with the comment
 *     "If absent, revoke current user's sessions";
 *   · the published spec: "**`targetUserId` is OPTIONAL, and omitting it
 *     revokes YOUR OWN sessions** … a client that fails to send the field does
 *     not get an error — it signs the caller out instead";
 *   · and #3419 itself, repeating both.
 *
 * So the CODE was right and the CONTRACT was wrong, in the alarming direction:
 * a client author reading the spec would defend against a hazard that does not
 * exist, and a reader might avoid a safe route. The fix makes the schema the
 * guarantee — required, non-empty, `.strict()` — so the promise lives where a
 * client can see it rather than in one hand-written line a refactor could drop.
 *
 * Its sibling `RemoveMfaEnrollmentSchema` carries the same `.strict()` for the
 * same reason, and #3330 is what the loose version cost there: a case typo
 * retargeted a CREDENTIAL REMOVAL to the caller and answered `200 { removed:
 * true }`. The difference is that this route had a hand-written check standing
 * in for the schema, and nothing tested it.
 */
/**
 * The mock SUPPLIES the ctx as the third argument, the way the real
 * `requirePermission` does after resolving it. Returning the bare handler
 * instead left `ctx` undefined, and the usecase assertion then compared
 * `undefined` to the context — a harness artefact that reads exactly like the
 * route failing to pass it.
 */
const requirePermissionMock = jest.fn();
jest.mock('@/lib/security/permission-middleware', () => ({
    __esModule: true,
    requirePermission: (perm: string, handler: (...a: unknown[]) => unknown) => {
        requirePermissionMock(perm);
        return (req: unknown, routeArgs: unknown) => handler(req, routeArgs, CTX);
    },
}));

const revokeUserSessionsMock = jest.fn();
jest.mock('@/app-layer/usecases/session-security', () => ({
    __esModule: true,
    revokeUserSessions: (...a: unknown[]) => revokeUserSessionsMock(...a),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { NextRequest } from 'next/server';
import { POST } from '@/app/api/t/[tenantSlug]/security/sessions/revoke-user/route';
import { RevokeSessionsInput } from '@/app-layer/schemas/mfa.schemas';
import { makeRequestContext } from '../helpers/make-context';

// Declared below the mock on purpose: the factory closes over `CTX` and is
// only invoked when the route is imported, by which time this has run.
const CALLER = 'clxcaller000000000000000a';
const TARGET = 'clxtarget000000000000000b';
const CTX = makeRequestContext('ADMIN', { userId: CALLER, tenantId: 't1' });

function call(body: unknown) {
    const req = new NextRequest('http://localhost/api/t/acme/security/sessions/revoke-user', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return POST(req, { params: Promise.resolve({ tenantSlug: 'acme' }) } as never);
}

beforeEach(() => {
    jest.clearAllMocks();
    revokeUserSessionsMock.mockResolvedValue({ userId: TARGET, newSessionVersion: 2 });
});

describe('a request with no usable target is REFUSED, and the caller is never the fallback', () => {
    it.each([
        ['an absent field', {}],
        ['an empty string', { targetUserId: '' }],
        ['a case typo', { targetUserid: TARGET }],
        ['the wrong field name', { userId: TARGET }],
        ['unparseable JSON', 'not json at all'],
    ])('refuses %s with a 400, and revokes nothing', async (_label, body) => {
        const res = await call(body);
        expect(res.status).toBe(400);
        // The assertion that matters: not merely that it refused, but that no
        // revocation happened. A route that answered 400 AFTER revoking the
        // caller's sessions would satisfy a status-only check.
        expect(revokeUserSessionsMock).not.toHaveBeenCalled();
    });

    it('never passes the CALLER as the target', async () => {
        for (const body of [{}, { targetUserId: '' }, { targetUserid: TARGET }] as const) {
            await call(body);
        }
        for (const callArgs of revokeUserSessionsMock.mock.calls) {
            expect(callArgs[1]).not.toBe(CALLER);
        }
        expect(revokeUserSessionsMock).not.toHaveBeenCalled();
    });

    it('revokes the named member when the id IS sent', async () => {
        // The positive control: without it, a schema that refused EVERYTHING
        // would satisfy every case above.
        const res = await call({ targetUserId: TARGET });
        expect(res.status).toBe(200);
        expect(revokeUserSessionsMock).toHaveBeenCalledWith(CTX, TARGET);
        expect(await res.json()).toMatchObject({ success: true, userId: TARGET });
    });
});

describe('the SCHEMA is the guarantee, not a hand-written check', () => {
    it('refuses an absent targetUserId', () => {
        // Required since #3419. While it was `.optional()`, the only thing
        // between an absent field and `revokeUserSessions(ctx, undefined)` was
        // one `if` in the route — and nothing executed it.
        expect(RevokeSessionsInput.safeParse({}).success).toBe(false);
    });

    it('refuses an empty string, which would otherwise mean "me" at the usecase', () => {
        expect(RevokeSessionsInput.safeParse({ targetUserId: '' }).success).toBe(false);
    });

    it('is STRICT, so a case typo is a 400 rather than a stripped key', () => {
        // Without `.strict()`, zod silently drops `targetUserid` and the
        // request becomes an absent-field one. That is exactly the shape #3330
        // found on the MFA-enrollment sibling, where it retargeted a credential
        // removal to the caller and answered 200.
        expect(RevokeSessionsInput.safeParse({ targetUserId: TARGET, targetUserid: 'x' }).success).toBe(false);
    });

    it('still accepts a well-formed id', () => {
        const parsed = RevokeSessionsInput.safeParse({ targetUserId: TARGET });
        expect(parsed.success).toBe(true);
    });
});
