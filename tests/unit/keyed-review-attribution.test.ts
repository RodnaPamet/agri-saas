/**
 * The KEYED review routes attribute to the key, never to the caller (#3358).
 *
 * These are the platform backstops. A support-scheme review is the only path
 * that makes an AI-extracted ДФЗ date visible to a tenant; a farm-claim
 * verification decides whether a farm's ЕИК is confirmed. The review record is
 * the evidence that a human checked before a farmer acted — and three of these
 * routes recorded a value the caller chose:
 *
 *   · the two farm-claim routes took `reviewedBy` from the request BODY;
 *   · support-scheme and news-derived-event review wrote
 *     `x-request-id ?? 'platform-admin'`, which LOOKS server-generated and is
 *     not — `src/middleware.ts` keeps a client-supplied value and generates
 *     one only when absent.
 *
 * So every case here sends a HOSTILE value and asserts it does not reach the
 * usecase. A test that only checked the happy path would pass against the code
 * this replaces, because the happy path never carried an attribution it should
 * not have.
 */
const platformKeyGateMock = jest.fn();
jest.mock('@/lib/auth/platform-key-gate', () => ({
    __esModule: true,
    platformKeyGate: (...a: unknown[]) => platformKeyGateMock(...a),
}));

const verifyFarmClaimMock = jest.fn();
const disputeFarmClaimMock = jest.fn();
const reopenFarmClaimMock = jest.fn();
jest.mock('@/app-layer/usecases/farm-identity-review', () => ({
    __esModule: true,
    verifyFarmClaim: (...a: unknown[]) => verifyFarmClaimMock(...a),
    disputeFarmClaim: (...a: unknown[]) => disputeFarmClaimMock(...a),
    reopenFarmClaim: (...a: unknown[]) => reopenFarmClaimMock(...a),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { NextRequest } from 'next/server';
import { POST as VERIFY } from '@/app/api/admin/farm-claims/[claimId]/verify/route';
import { POST as DISPUTE } from '@/app/api/admin/farm-claims/[claimId]/dispute/route';
import { POST as REOPEN } from '@/app/api/admin/farm-claims/[claimId]/reopen/route';

const VALID_EIK = '831391124';
/** What the column must hold: which KEY GENERATION authorised the review. */
const EXPECTED = 'platform-key:current';

function req(url: string, body: unknown, headers: Record<string, string> = {}) {
    return new NextRequest(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
    });
}

beforeEach(() => {
    jest.clearAllMocks();
    platformKeyGateMock.mockReturnValue({
        ok: true,
        actor: { kind: 'platform-key', generation: 'current' },
    });
    verifyFarmClaimMock.mockResolvedValue({ result: 'VERIFIED' });
    disputeFarmClaimMock.mockResolvedValue({ result: 'DISPUTED' });
    reopenFarmClaimMock.mockResolvedValue({ result: 'REOPENED' });
});

describe('POST /api/admin/farm-claims/{claimId}/verify', () => {
    const url = 'http://localhost/api/admin/farm-claims/c-1/verify';
    const params = { params: Promise.resolve({ claimId: 'c-1' }) };

    it('attributes the review to the key generation', async () => {
        const res = await VERIFY(req(url, { eik: VALID_EIK }), params as never);
        expect(res.status).toBe(200);
        expect(verifyFarmClaimMock).toHaveBeenCalledWith(
            expect.objectContaining({ claimId: 'c-1', eik: VALID_EIK, reviewedBy: EXPECTED }),
        );
    });

    it('IGNORES a reviewedBy in the body — the field it used to read', async () => {
        await VERIFY(req(url, { eik: VALID_EIK, reviewedBy: 'approved-by-the-ministry' }), params as never);
        const arg = verifyFarmClaimMock.mock.calls[0]![0] as { reviewedBy: string };
        expect(arg.reviewedBy).toBe(EXPECTED);
        expect(arg.reviewedBy).not.toContain('ministry');
    });

    it('IGNORES an x-request-id — the header its siblings used to read', async () => {
        await VERIFY(
            req(url, { eik: VALID_EIK }, { 'x-request-id': 'checked-by-the-agronomist' }),
            params as never,
        );
        const arg = verifyFarmClaimMock.mock.calls[0]![0] as { reviewedBy: string };
        expect(arg.reviewedBy).toBe(EXPECTED);
        expect(arg.reviewedBy).not.toContain('agronomist');
    });

    it('records the PREVIOUS generation when that is the key presented', async () => {
        // Rotation is the reason the generation is worth recording at all: it
        // narrows a compromise window to one side of a rotation.
        platformKeyGateMock.mockReturnValue({
            ok: true,
            actor: { kind: 'platform-key', generation: 'previous' },
        });
        await VERIFY(req(url, { eik: VALID_EIK }), params as never);
        const arg = verifyFarmClaimMock.mock.calls[0]![0] as { reviewedBy: string };
        expect(arg.reviewedBy).toBe('platform-key:previous');
    });

    it('refuses before the usecase when the key is wrong', async () => {
        platformKeyGateMock.mockReturnValue({
            ok: false,
            response: new Response(JSON.stringify({ error: 'nope' }), { status: 401 }),
        });
        const res = await VERIFY(req(url, { eik: VALID_EIK }), params as never);
        expect(res.status).toBe(401);
        expect(verifyFarmClaimMock).not.toHaveBeenCalled();
    });
});

describe('POST /api/admin/farm-claims/{claimId}/dispute', () => {
    const url = 'http://localhost/api/admin/farm-claims/c-1/dispute';
    const params = { params: Promise.resolve({ claimId: 'c-1' }) };

    it('attributes the dispute to the key generation, keeping the reason', async () => {
        const res = await DISPUTE(req(url, { reason: 'ЕИК не съвпада' }), params as never);
        expect(res.status).toBe(200);
        expect(disputeFarmClaimMock).toHaveBeenCalledWith(
            expect.objectContaining({ claimId: 'c-1', reason: 'ЕИК не съвпада', reviewedBy: EXPECTED }),
        );
    });

    it('IGNORES a reviewedBy in the body', async () => {
        await DISPUTE(
            req(url, { reason: 'ЕИК не съвпада', reviewedBy: 'refused-by-the-ministry' }),
            params as never,
        );
        const arg = disputeFarmClaimMock.mock.calls[0]![0] as { reviewedBy: string };
        expect(arg.reviewedBy).toBe(EXPECTED);
        expect(arg.reviewedBy).not.toContain('ministry');
    });

    it('still requires the reason — the one body field that IS the caller’s to give', async () => {
        // The refusal must stay a refusal: dropping the attribution field from
        // this body must not loosen what remains of it.
        const res = await DISPUTE(req(url, {}), params as never);
        expect(res.status).toBe(400);
        expect(disputeFarmClaimMock).not.toHaveBeenCalled();
    });
});

describe('POST /api/admin/farm-claims/{claimId}/reopen', () => {
    const url = 'http://localhost/api/admin/farm-claims/c-1/reopen';
    const params = { params: Promise.resolve({ claimId: 'c-1' }) };

    it('attributes it to the key generation, whatever the body says, keeping the reason', async () => {
        const res = await REOPEN(req(url, { reason: 'сгрешена цифра', reviewedBy: 'the-ministry' }), params as never);
        expect(res.status).toBe(200);
        expect(reopenFarmClaimMock).toHaveBeenCalledWith({
            claimId: 'c-1',
            reason: 'сгрешена цифра',
            reviewedBy: EXPECTED,
        });
    });

    it('requires the reason, and the key', async () => {
        expect((await REOPEN(req(url, {}), params as never)).status).toBe(400);
        platformKeyGateMock.mockReturnValue({ ok: false, response: new Response('{}', { status: 401 }) });
        expect((await REOPEN(req(url, { reason: 'x' }), params as never)).status).toBe(401);
        expect(reopenFarmClaimMock).not.toHaveBeenCalled();
    });

    it('refuses a reason that holds an ЕГН, at both of the doors that take one', async () => {
        reopenFarmClaimMock.mockResolvedValue({ result: 'REASON_LOOKS_LIKE_EGN' });
        disputeFarmClaimMock.mockResolvedValue({ result: 'REASON_LOOKS_LIKE_EGN' });
        for (const door of [REOPEN, DISPUTE]) {
            const res = await door(req(url, { reason: 'x' }), params as never);
            expect(res.status).toBe(400);
            await expect(res.json()).resolves.toEqual({ result: 'REASON_LOOKS_LIKE_EGN' });
        }
    });

    it('answers 409 for a claim that is not disputed', async () => {
        reopenFarmClaimMock.mockResolvedValue({ result: 'NOT_DISPUTED' });
        expect((await REOPEN(req(url, { reason: 'x' }), params as never)).status).toBe(409);
    });
});
