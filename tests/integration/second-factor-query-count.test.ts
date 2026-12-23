/**
 * #3798 — what working out the owed second factors COSTS, in statements, at 1
 * farm and at 60.
 *
 * `resolveMfaRequirementsForTenants` runs on every `auth()` (the cookie's
 * `jwt` callback) and every bearer request, and since #3798 it reads WHICH
 * farms from the database rather than the capped claim. So its cost must not
 * grow with the number of farms, and a person whose farms ask for nothing must
 * pay as little as possible. That is a statement about behaviour, so it is
 * measured where statements leave — `pg.Client.prototype.query`, which a pool
 * query and a checked-out client both reach — rather than read from source.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';

import { DB_AVAILABLE } from './db-helper';

import { prisma } from '@/lib/prisma';
import { resolveMfaRequirementsForTenants } from '@/lib/auth/mfa-requirement';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `sfqc-${randomUUID().slice(0, 8)}`;

async function countStatements<T>(fn: () => Promise<T>): Promise<{ n: number; result: T }> {
    const spy = jest.spyOn(pg.Client.prototype, 'query');
    try {
        const result = await fn();
        return { n: spy.mock.calls.length, result };
    } finally {
        spy.mockRestore();
    }
}

type Shape = 'no settings row' | 'DISABLED' | 'REQUIRED';

/** A person in `size` farms of one shape, enrolled everywhere a policy exists. */
async function person(size: number, shape: Shape) {
    const userId = (await prisma.user.create({
        data: { email: `${TAG}-${randomUUID().slice(0, 6)}@example.test` },
        select: { id: true },
    })).id;
    const enrollmentIds: string[] = [];
    for (let i = 0; i < size; i++) {
        const id = `${TAG}-${randomUUID().slice(0, 8)}`;
        await prisma.tenant.create({ data: { id, name: id, slug: id } });
        await prisma.tenantMembership.create({ data: { tenantId: id, userId, role: 'EDITOR', status: 'ACTIVE' } });
        if (shape === 'no settings row') continue;
        await prisma.tenantSecuritySettings.create({ data: { tenantId: id, mfaPolicy: shape } });
        enrollmentIds.push((await prisma.userMfaEnrollment.create({
            data: { userId, tenantId: id, type: 'TOTP', secretEncrypted: 'synthetic-not-a-secret', isVerified: true, verifiedAt: new Date() },
            select: { id: true },
        })).id);
    }
    return { userId, enrollmentIds };
}

describeFn('the owed second factors cost the same at 1 farm as at 60 (#3798)', () => {
    afterAll(async () => {
        await prisma.userMfaEnrollment.deleteMany({ where: { tenantId: { startsWith: TAG } } });
        await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: { startsWith: TAG } } });
        await prisma.tenantMembership.deleteMany({ where: { tenantId: { startsWith: TAG } } });
        await prisma.tenant.deleteMany({ where: { id: { startsWith: TAG } } });
    });

    it.each([
        // One read: the policies, filtered to the person's live farms.
        ['no farm has a settings row', 'no settings row' as Shape, false, 1, 0],
        ['every farm has MFA off', 'DISABLED' as Shape, false, 1, 0],
        // + the enrolments of the governed farms; nothing owed, so no slug.
        ['every farm REQUIRES a code, all presented', 'REQUIRED' as Shape, true, 2, 0],
        // + the Entra-gate stamps of the owed farms (none here, so no provider
        // read) and the owing farm's slug — both only while something is owed.
        ['every farm REQUIRES a code, none presented', 'REQUIRED' as Shape, false, 4, 'all' as const],
    ])('%s', async (label, shape, presented, expected, owed) => {
        const small = await person(1, shape);
        const large = await person(60, shape);
        const factors = (p: { enrollmentIds: string[] }) => ({
            byPasskey: false, enrollmentIds: presented ? p.enrollmentIds : [],
        });

        const s = await countStatements(() => resolveMfaRequirementsForTenants({ userId: small.userId, factors: factors(small) }));
        const l = await countStatements(() => resolveMfaRequirementsForTenants({ userId: large.userId, factors: factors(large) }));

        console.log(`[second-factor-cost] ${label}: ${s.n} statement(s) at 1 farm, ${l.n} at 60`);
        // Positive control: the answer really covers 60 farms (a cache or an
        // early return would make the counts equal for the wrong reason).
        expect(l.result.dependencyFailure).toBe(false);
        expect(l.result.pendingTenantIds).toHaveLength(owed === 'all' ? 60 : 0);
        expect(s.result.pendingTenantIds).toHaveLength(owed === 'all' ? 1 : 0);
        if (owed === 'all') expect(l.result.owingSlug).toEqual(expect.stringContaining(TAG));

        expect(l.n).toBe(s.n);
        expect(l.n).toBe(expected);
    }, 180_000);
});
