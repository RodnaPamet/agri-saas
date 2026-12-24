/**
 * The two doors a УРН comes in by carry it to the usecase (OD76, #3862). What
 * the usecases do with it is `tests/integration/farm-verified-by-urn.test.ts`.
 */
const permissionKeys: string[] = [];
jest.mock('@/lib/security/permission-middleware', () => ({
    requirePermission: (key: string, handler: (...a: unknown[]) => unknown) => async (req: unknown, args: unknown) => {
        permissionKeys.push(key);
        return handler(req, args, { userId: 'u-1', tenantId: 't-1' });
    },
}));
const submitFarmUrn = jest.fn();
jest.mock('@/app-layer/usecases/farm-identity-claim', () => ({
    submitFarmUrn: (...a: unknown[]) => submitFarmUrn(...a),
}));
const createFarmForUser = jest.fn();
jest.mock('@/app-layer/usecases/farm-creation', () => ({
    createFarmForUser: (...a: unknown[]) => createFarmForUser(...a),
    listMyFarms: jest.fn(async () => []),
}));
jest.mock('@/lib/feature-flags', () => ({ assertFeatureEnabled: jest.fn(async () => undefined) }));
jest.mock('@/app-layer/context', () => ({
    getUserCtx: jest.fn(async () => ({ userId: 'u-1', email: 'u1@example.test' })),
}));

import { NextRequest } from 'next/server';

import { POST as CREATE_FARM } from '@/app/api/me/farms/route';
import { POST as SUBMIT_URN } from '@/app/api/t/[tenantSlug]/admin/farm-profile/urn/route';

const post = (path: string, body: unknown) =>
    new NextRequest(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
const args = { params: Promise.resolve({ tenantSlug: 'acme' }) };

beforeEach(() => {
    permissionKeys.length = 0;
    submitFarmUrn.mockReset().mockResolvedValue({ identityVerification: 'pending_review' });
    createFarmForUser.mockReset().mockResolvedValue({
        farm: { id: 't-1', slug: 'acme', name: 'Acme' },
        identityVerification: 'pending_review',
    });
});

describe('POST /api/t/{tenantSlug}/admin/farm-profile/urn', () => {
    it('is for the farm’s administrators, and passes the number on', async () => {
        const res = await SUBMIT_URN(post('/api/t/acme/admin/farm-profile/urn', { urn: ' 7041 2233 ' }), args as never);
        expect(res.status).toBe(201);
        await expect(res.json()).resolves.toEqual({ identityVerification: 'pending_review' });
        expect(permissionKeys).toEqual(['admin.manage']);
        expect(submitFarmUrn).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-1' }), { urn: '7041 2233' });
    });

    it.each([[{}], [{ urn: '  ' }], [{ urn: 70412233 }]])('refuses %j', async (body) => {
        const res = await SUBMIT_URN(post('/api/t/acme/admin/farm-profile/urn', body), args as never);
        expect(res.status).toBe(400);
        expect(submitFarmUrn).not.toHaveBeenCalled();
    });
});

describe('POST /api/me/farms', () => {
    it('passes a УРН on beside the ЕИК', async () => {
        await CREATE_FARM(post('/api/me/farms', { name: 'Acme', urn: '70412233' }), {} as never);
        expect(createFarmForUser.mock.calls[0][1]).toMatchObject({ name: 'Acme', eik: null, urn: '70412233' });
    });

    it('and a client that knows nothing of it sends what it always did', async () => {
        const res = await CREATE_FARM(post('/api/me/farms', { name: 'Acme', eik: '831641791' }), {} as never);
        expect(res.status).toBe(201);
        expect(createFarmForUser.mock.calls[0][1]).toMatchObject({ eik: '831641791', urn: null });
    });
});
