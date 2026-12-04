/**
 * Removing an MFA enrolment acts on who you NAMED, or refuses — #3330.
 *
 * ## The defect
 *
 * `DELETE /t/{slug}/security/mfa/enroll` read `targetUserId` out of an
 * optional body inside an empty `catch`, and the usecase resolved
 * `targetUserId || ctx.userId`. So a case typo, the wrong field name, an
 * empty string, malformed JSON or a missing `Content-Type` ALL silently
 * retargeted the removal to the CALLER and answered `200 { removed: true }`.
 *
 * An admin resetting a locked-out member could remove their own second factor
 * and read the response as success — and `removed: true` is *more* reassuring
 * in the wrong case, because the admin's enrolment certainly existed while the
 * target's might not have. `UserMfaEnrollment` is a fail-closed audit entity,
 * so the trail recorded the wrong subject faithfully.
 *
 * ## Why this executes rather than reading the schema
 *
 * The strict schema is covered by its own parse tests, and those cannot reach
 * the thing that actually went wrong: the distinction between a body that is
 * ABSENT and one that is PRESENT AND UNREADABLE. That lived in the handler's
 * `catch`, not in any schema, so only calling the handler can grade it.
 *
 * Each case asserts the SUBJECT the usecase was asked about, not merely the
 * status — a 200 was always available, and the defect was who it was a 200
 * about.
 */
import { NextRequest } from 'next/server';

const getSessionOrThrow = jest.fn();
jest.mock('@/lib/auth', () => ({
    ...jest.requireActual('@/lib/auth'),
    getSessionOrThrow: (...a: unknown[]) => getSessionOrThrow(...a),
}));

const resolveTenantContext = jest.fn();
jest.mock('@/lib/tenant-context', () => ({
    ...jest.requireActual('@/lib/tenant-context'),
    resolveTenantContext: (...a: unknown[]) => resolveTenantContext(...a),
}));

const removeMfaEnrollment = jest.fn();
jest.mock('@/app-layer/usecases/mfa-enrollment', () => ({
    removeMfaEnrollment: (...a: unknown[]) => removeMfaEnrollment(...a),
}));

jest.mock('@/app-layer/usecases/mfa', () => ({ getUserMfaStatus: jest.fn() }));

const CALLER = 'u_admin';

function req(body?: string): NextRequest {
    return new NextRequest('http://localhost/api/t/farm/security/mfa/enroll', {
        method: 'DELETE',
        ...(body === undefined ? {} : { body }),
    });
}

/** What subject did the usecase get asked about? `undefined` means "the caller". */
async function subjectFor(body?: string): Promise<
    { ok: true; target: string | undefined } | { ok: false; status: number; code?: string }
> {
    removeMfaEnrollment.mockResolvedValue({ removed: true });
    const { DELETE } = await import(
        '@/app/api/t/[tenantSlug]/security/mfa/enroll/route'
    );
    try {
        const res = await DELETE(req(body), { params: Promise.resolve({ tenantSlug: 'farm' }) });
        if (res.status >= 400) {
            const payload = (await res.json()) as { error?: { code?: string } };
            return { ok: false, status: res.status, code: payload.error?.code };
        }
        return { ok: true, target: removeMfaEnrollment.mock.calls.at(-1)?.[1] };
    } catch (err) {
        const e = err as { status?: number; code?: string };
        return { ok: false, status: e.status ?? 500, code: e.code };
    }
}

beforeEach(() => {
    jest.clearAllMocks();
    // The shape `getTenantCtx` consumes, taken from the #3185 harness next
    // door rather than guessed: a session, and a resolver answer whose
    // `tenant` is an object.
    getSessionOrThrow.mockResolvedValue({ userId: CALLER, tenantId: 't1', mfaPendingTenantIds: [] });
    resolveTenantContext.mockResolvedValue({
        tenant: { id: 't1', slug: 'farm' },
        role: 'ADMIN',
        permissions: { canAdmin: true },
        appPermissions: {},
    });
});

describe('MFA enrolment removal targets who you named (#3330)', () => {
    it('NO BODY still removes your own — the legitimate self-removal case', async () => {
        // Must keep working: this is how a person removes their own enrolment,
        // and it is the case the old `catch` was written for.
        const r = await subjectFor(undefined);
        expect(r).toEqual({ ok: true, target: undefined });
    });

    it('a NAMED target is passed through unchanged', async () => {
        const r = await subjectFor(JSON.stringify({ targetUserId: 'u_member' }));
        expect(r).toEqual({ ok: true, target: 'u_member' });
    });

    it.each([
        ['a case typo', '{"targetUserid":"u_member"}'],
        ['the wrong field name', '{"userId":"u_member"}'],
        ['an empty target', '{"targetUserId":""}'],
        ['an extra unknown key', '{"targetUserId":"u_member","force":true}'],
    ])('REFUSES %s rather than retargeting to the caller', async (_label, body) => {
        const r = await subjectFor(body);
        // The assertion is on BOTH halves: refused, and the usecase never
        // reached. Asserting the status alone would pass if the handler
        // answered 400 after already removing something.
        expect(r).toMatchObject({ ok: false, status: 400, code: 'INVALID_BODY' });
        expect(removeMfaEnrollment).not.toHaveBeenCalled();
    });

    it('REFUSES an unreadable body under a DIFFERENT code from a wrong one', async () => {
        // The distinction the empty `catch` erased, and the reason this test
        // executes the handler rather than the schema: a schema never sees
        // malformed JSON at all. The code differs from the case above on
        // purpose — bytes that are not JSON and JSON that is not this request
        // are fixed by different people.
        const r = await subjectFor('{not json');
        expect(r).toMatchObject({ ok: false, status: 400, code: 'INVALID_JSON' });
        expect(removeMfaEnrollment).not.toHaveBeenCalled();
    });

    it('and an EMPTY body string is treated as absent, not as unreadable', async () => {
        // A client sending `Content-Length: 0` must land on self-removal
        // rather than a 400 — the boundary between the two cases above.
        const r = await subjectFor('');
        expect(r).toEqual({ ok: true, target: undefined });
    });
});
