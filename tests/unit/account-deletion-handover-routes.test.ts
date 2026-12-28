/**
 * The handover routes at the HTTP seam (owner decision 2026-12-22).
 *
 * Two asymmetries, both asserted rather than inferred from the absence of an
 * option:
 *
 *   - SUSPENDED: cancelling the deletion is allowed (`allowSuspended`, #1667)
 *     and a handover is not. An account locked out of its farms must not decide
 *     who runs them, and a handover is not a way out of the suspension.
 *   - FROZEN (deletion pending): a handover IS allowed, because it only gives
 *     control away and is the one fix for a farm left ownerless. The freeze is
 *     decided by `isDeletionFreezeExempt`, so that predicate is asserted
 *     directly, with a frozen account route beside it as the control. The
 *     route-level freeze check takes its caller from the request TOKEN rather
 *     than from `auth()`, so a route test with a mocked session could not tell
 *     an exemption from a skipped check.
 */
const auth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => auth() }));

const isAccountSuspended = jest.fn();
jest.mock('@/lib/auth/suspension', () => ({
    ...jest.requireActual('@/lib/auth/suspension'),
    isAccountSuspended: (userId: string) => isAccountSuspended(userId),
}));

const handOverFarm = jest.fn();
const listFarmsLeftWithoutOwner = jest.fn();
jest.mock('@/app-layer/usecases/sole-owner-handover', () => ({
    handOverFarm: (...a: unknown[]) => handOverFarm(...a),
    listFarmsLeftWithoutOwner: (...a: unknown[]) => listFarmsLeftWithoutOwner(...a),
}));

const handOverOrg = jest.fn();
const listOrgsLeftWithoutAdmin = jest.fn();
jest.mock('@/app-layer/usecases/sole-admin-handover', () => ({
    handOverOrg: (...a: unknown[]) => handOverOrg(...a),
    listOrgsLeftWithoutAdmin: (...a: unknown[]) => listOrgsLeftWithoutAdmin(...a),
}));

const cancelAccountDeletion = jest.fn();
jest.mock('@/app-layer/usecases/account-erasure', () => ({
    ...jest.requireActual('@/app-layer/usecases/account-erasure'),
    cancelAccountDeletion: (...a: unknown[]) => cancelAccountDeletion(...a),
}));

import { NextRequest } from 'next/server';

import { isDeletionFreezeExempt } from '@/lib/auth/deletion-freeze-exempt';
import { codedForbidden } from '@/lib/errors/types';
import { POST as HANDOVER } from '@/app/api/account/deletion/handover/route';
import { POST as ORG_HANDOVER } from '@/app/api/account/deletion/org-handover/route';
import { GET as FARMS } from '@/app/api/account/deletion/farms/route';
import { DELETE as CANCEL } from '@/app/api/account/deletion/route';

const SESSION = { user: { id: 'u-1', email: 'farmer@example.com' } };
const ctx = () => ({ params: Promise.resolve({}) });
const handoverReq = (body: unknown) =>
    new NextRequest('https://app.agrent.bg/api/account/deletion/handover', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
    });
const ORG_BODY = { orgSlug: 'grupa', newAdminUserId: 'u-2' };
const BODY = { tenantSlug: 'izgrev', newOwnerUserId: 'u-2' };

beforeEach(() => {
    jest.clearAllMocks();
    auth.mockResolvedValue(SESSION);
    isAccountSuspended.mockResolvedValue(false);
    handOverFarm.mockResolvedValue({ tenantSlug: 'izgrev', newOwnerUserId: 'u-2', previousOwnerRole: 'ADMIN' });
    listFarmsLeftWithoutOwner.mockResolvedValue([]);
    listOrgsLeftWithoutAdmin.mockResolvedValue([]);
    handOverOrg.mockResolvedValue(ORG_BODY);
    cancelAccountDeletion.mockResolvedValue({ applied: true, wasRequested: true });
});

describe('POST /api/account/deletion/handover', () => {
    it('hands over for an ordinary account — the control', async () => {
        const res = await HANDOVER(handoverReq(BODY), ctx());
        expect(res.status).toBe(200);
        expect(handOverFarm).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-1' }), BODY);
        expect(await res.json()).toEqual({ tenantSlug: 'izgrev', newOwnerUserId: 'u-2', previousOwnerRole: 'ADMIN' });
    });

    it('refuses a SUSPENDED caller with ACCOUNT_SUSPENDED and changes nothing', async () => {
        isAccountSuspended.mockResolvedValue(true);
        const res = await HANDOVER(handoverReq(BODY), ctx());
        expect(res.status).toBe(403);
        expect((await res.json()).error.code).toBe('ACCOUNT_SUSPENDED');
        expect(handOverFarm).not.toHaveBeenCalled();
    });

    it('…while the same suspended caller may still CANCEL the deletion', async () => {
        isAccountSuspended.mockResolvedValue(true);
        const res = await CANCEL(
            new NextRequest('https://app.agrent.bg/api/account/deletion', { method: 'DELETE' }),
            ctx(),
        );
        expect(res.status).toBe(200);
        expect(cancelAccountDeletion).toHaveBeenCalledWith('u-1');
    });

    it('hands a BEARER session’s per-farm second-factor claims to the usecase', async () => {
        // A native bearer keeps the session-wide `mfaPending` false and lists
        // the farms still owed in `mfaPendingTenantIds` (#3199), so
        // `getUserCtx` admits it and the usecase must refuse per farm. That
        // only works if the claims reach it.
        auth.mockResolvedValue({
            user: {
                ...SESSION.user,
                mfaPending: false,
                mfaPendingTenantIds: ['t-izgrev'],
                membershipsTruncated: false,
            },
        });
        handOverFarm.mockRejectedValue(codedForbidden('MFA_REQUIRED', 'MFA verification required.'));

        const res = await HANDOVER(handoverReq(BODY), ctx());
        expect(handOverFarm).toHaveBeenCalledWith(
            expect.objectContaining({
                mfaPendingTenantIds: ['t-izgrev'],
            }),
            BODY,
        );
        expect(res.status).toBe(403);
        expect((await res.json()).error.code).toBe('MFA_REQUIRED');
    });

    it.each([[{}], [{ tenantSlug: 'izgrev' }], [{ newOwnerUserId: 'u-2' }], [null]])(
        'answers 400 HANDOVER_INPUT_REQUIRED for %p',
        async (body) => {
            const res = await HANDOVER(handoverReq(body), ctx());
            expect(res.status).toBe(400);
            expect((await res.json()).error.code).toBe('HANDOVER_INPUT_REQUIRED');
            expect(handOverFarm).not.toHaveBeenCalled();
        },
    );

    it('refuses an anonymous caller', async () => {
        auth.mockResolvedValue(null);
        const res = await HANDOVER(handoverReq(BODY), ctx());
        expect(res.status).toBe(401);
        expect(handOverFarm).not.toHaveBeenCalled();
    });
});

describe('POST /api/account/deletion/org-handover (#3797)', () => {
    const post = (body: unknown) =>
        ORG_HANDOVER(
            new NextRequest('https://app.agrent.bg/api/account/deletion/org-handover', {
                method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
            }),
            ctx(),
        );

    it('hands over for an ordinary account, and is open during the deletion freeze', async () => {
        const res = await post(ORG_BODY);
        expect(res.status).toBe(200);
        expect(handOverOrg).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-1' }), ORG_BODY);
        expect(isDeletionFreezeExempt('/api/account/deletion/org-handover', 'POST')).toBe(true);
    });

    it('refuses a suspended caller, an anonymous one and a body without both ids', async () => {
        const bad = await post({ orgSlug: 'grupa' });
        expect([bad.status, (await bad.json()).error.code]).toEqual([400, 'ORG_HANDOVER_INPUT_REQUIRED']);
        isAccountSuspended.mockResolvedValue(true);
        const suspended = await post(ORG_BODY);
        expect([suspended.status, (await suspended.json()).error.code]).toEqual([403, 'ACCOUNT_SUSPENDED']);
        auth.mockResolvedValue(null);
        expect((await post(ORG_BODY)).status).toBe(401);
        expect(handOverOrg).not.toHaveBeenCalled();
    });
});

describe('GET /api/account/deletion/farms', () => {
    it('returns the caller’s farms, uncached', async () => {
        listFarmsLeftWithoutOwner.mockResolvedValue([
            { tenantSlug: 'izgrev', farmName: 'Изгрев', otherActiveMembers: 2, candidates: [] },
        ]);
        listOrgsLeftWithoutAdmin.mockResolvedValue([{ orgSlug: 'grupa' }]);
        const res = await FARMS(new NextRequest('https://app.agrent.bg/api/account/deletion/farms'), ctx());
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toMatchObject({ farms: [{ tenantSlug: 'izgrev' }], organizations: [{ orgSlug: 'grupa' }] });
        expect(listFarmsLeftWithoutOwner).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u-1' }));
    });
});

describe('the 30-day deletion freeze', () => {
    it('leaves the handover reachable', () => {
        expect(isDeletionFreezeExempt('/api/account/deletion/handover', 'POST')).toBe(true);
    });

    it('still freezes a route that shows the person to other farms — the control', () => {
        // Without this, a predicate answering `true` for everything would pass.
        expect(isDeletionFreezeExempt('/api/account/profile', 'PATCH')).toBe(false);
    });
});
