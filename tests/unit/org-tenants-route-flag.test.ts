/**
 * `POST /api/org/{orgSlug}/tenants` creates a FARM, so it follows the same
 * switch as `POST /api/me/farms`: closing registration closes both doors.
 */
import { NextRequest } from 'next/server';

const createTenantUnderOrg = jest.fn();
jest.mock('@/app-layer/usecases/org-tenants', () => ({
    createTenantUnderOrg: (...a: unknown[]) => createTenantUnderOrg(...a),
}));

const getOrgCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({ getOrgCtx: (...a: unknown[]) => getOrgCtx(...a) }));

const findMany = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = {
        featureFlag: { findMany: (...a: unknown[]) => findMany(...a) },
        featureFlagCohortMember: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return { __esModule: true, default: client, prisma: client };
});
jest.mock('@/lib/redis', () => ({ getRedis: () => null, getCacheRedis: () => null }));

import { POST } from '@/app/api/org/[orgSlug]/tenants/route';

const call = () =>
    POST(
        new NextRequest('http://localhost/api/org/acme/tenants', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'North farm', slug: 'north-farm' }),
        }),
        { params: Promise.resolve({ orgSlug: 'acme' }) },
    );

beforeEach(() => {
    jest.clearAllMocks();
    getOrgCtx.mockResolvedValue({
        userId: 'u-1',
        organizationId: 'o-1',
        orgSlug: 'acme',
        permissions: { canManageTenants: true },
    });
    createTenantUnderOrg.mockResolvedValue({ tenant: { id: 't-1' }, provisionedAdmins: 0 });
});

it('is a 404 while farm registration is off, and creates nothing', async () => {
    findMany.mockResolvedValue([{ key: 'social.farm-registration', enabled: false, cohorts: [] }]);

    const res = await call();

    expect(res.status).toBe(404);
    expect(createTenantUnderOrg).not.toHaveBeenCalled();
});

it('control: creates the farm while registration is on', async () => {
    findMany.mockResolvedValue([{ key: 'social.farm-registration', enabled: true, cohorts: [] }]);

    const res = await call();

    expect(res.status).toBe(201);
    expect(createTenantUnderOrg).toHaveBeenCalledTimes(1);
});
