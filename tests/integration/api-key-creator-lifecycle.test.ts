/**
 * An API key stands only while its farm and its creator do.
 *
 * Every case starts from a key that WORKS, changes one fact about the farm or
 * the person, and requires the next call to be refused — then puts the fact
 * back and requires it to work again, so a refusal cannot be explained by a
 * key that never authenticated.
 */
let mockPlatformSlug: string | undefined;
// API keys exist on the platform farm only (owner ruling 2026-12-22), so the
// farm under test is it.
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return {
        env: new Proxy(actual.env, {
            get: (t, k) => (k === 'PLATFORM_TENANT_SLUG' ? mockPlatformSlug : t[k as string]),
        }),
    };
});

import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { MembershipStatus, Role } from '@prisma/client';

import { getTenantCtx } from '@/app-layer/context';
import { generateApiKey } from '@/lib/auth/api-key-auth';
import { hashForLookup } from '@/lib/security/encryption';
import { prismaTestClient } from '../helpers/db';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const prisma = prismaTestClient();
const SLUG = `keylife-${randomUUID().slice(0, 8)}`;

let tenantId = '';
let creatorId = '';
let key = '';

async function user(): Promise<string> {
    const email = `${SLUG}-${randomUUID().slice(0, 6)}@example.test`;
    return (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
}

const call = (method = 'GET') =>
    getTenantCtx(
        { tenantSlug: SLUG },
        new NextRequest(`http://localhost:3000/api/t/${SLUG}/tasks`, {
            method,
            headers: { authorization: `Bearer ${key}` },
        }),
    );

const setMembership = (data: { role?: Role; status?: MembershipStatus; customRoleId?: string | null }) =>
    prisma.tenantMembership.update({ where: { tenantId_userId: { tenantId, userId: creatorId } }, data });

describeFn('API key — the farm and the creator', () => {
    beforeAll(async () => {
        mockPlatformSlug = SLUG;
        tenantId = (await prisma.tenant.create({ data: { name: SLUG, slug: SLUG } })).id;
        await prisma.tenantMembership.create({
            data: { tenantId, userId: await user(), role: Role.OWNER, status: MembershipStatus.ACTIVE },
        });
        creatorId = await user();
        await prisma.tenantMembership.create({
            data: { tenantId, userId: creatorId, role: Role.ADMIN, status: MembershipStatus.ACTIVE },
        });
        const { plaintext, keyHash, keyPrefix } = generateApiKey();
        key = plaintext;
        await prisma.tenantApiKey.create({
            data: { tenantId, name: 'k', keyHash, keyPrefix, scopes: ['*'], createdById: creatorId },
        });
    });

    beforeEach(async () => {
        await expect(call('POST')).resolves.toMatchObject({ userId: creatorId, tenantId });
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('is refused while the farm is deleted', async () => {
        await prisma.tenant.update({ where: { id: tenantId }, data: { deletedAt: new Date() } });
        await expect(call()).rejects.toMatchObject({ status: 401 });
        await prisma.tenant.update({ where: { id: tenantId }, data: { deletedAt: null } });
    });

    it('is refused while its creator is suspended', async () => {
        await prisma.user.update({ where: { id: creatorId }, data: { suspendedAt: new Date() } });
        await expect(call()).rejects.toMatchObject({ status: 401 });
        await prisma.user.update({ where: { id: creatorId }, data: { suspendedAt: null } });
    });

    it.each([MembershipStatus.DEACTIVATED, MembershipStatus.REMOVED])(
        'is refused while its creator is %s',
        async (status) => {
            await setMembership({ status });
            await expect(call()).rejects.toMatchObject({ status: 401 });
            await setMembership({ status: MembershipStatus.ACTIVE });
        },
    );

    it('is refused once its creator is no longer an admin, by role or by custom role', async () => {
        await setMembership({ role: Role.READER });
        await expect(call()).rejects.toMatchObject({ status: 401 });
        await setMembership({ role: Role.ADMIN });

        const role = await prisma.tenantCustomRole.create({
            data: { tenantId, name: SLUG, baseRole: Role.EDITOR, permissionsJson: {} },
        });
        await setMembership({ customRoleId: role.id });
        await expect(call()).rejects.toMatchObject({ status: 401 });
        await setMembership({ customRoleId: null });
    });

    it('reads but does not write while its creator is leaving', async () => {
        await prisma.user.update({ where: { id: creatorId }, data: { deletionRequestedAt: new Date() } });
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            await expect(call(method)).rejects.toMatchObject({ code: 'ACCOUNT_DELETION_PENDING', status: 403 });
        }
        await expect(call('GET')).resolves.toMatchObject({ tenantId });
        await prisma.user.update({ where: { id: creatorId }, data: { deletionRequestedAt: null } });
    });
});
