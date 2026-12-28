/**
 * `getTenantCtx` enforces the operator lockdown and the person-level gates
 * itself, from the row rather than the claim.
 *
 * The Edge applies the same rules from JWT claims. These cases put a session
 * in front of the resolver whose claims say nothing is wrong — an ADMIN claim
 * over a MECHANISATOR row — and require the row to decide. `auth()` is the
 * only double that matters; the membership is real.
 *
 * Every refusal is paired with the same person on a screen they must keep:
 * a resolver that refused everybody would otherwise pass.
 */
const auth = jest.fn();
jest.mock('@/auth', () => ({
    auth: () => auth(),
    authOptions: {},
    buildSessionClaims: jest.fn(),
}));

const requestHeaders = new Map<string, string>();
jest.mock('next/headers', () => ({
    headers: async () => ({ get: (k: string) => requestHeaders.get(k.toLowerCase()) ?? null }),
    cookies: async () => ({ get: () => undefined }),
}));

import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { MembershipStatus, Role } from '@prisma/client';

import { getLegacyCtx, getTenantCtx, getUserCtx } from '@/app-layer/context';
import { getTenantServerContext } from '@/lib/server/tenant-context.server';
import { REQUEST_PATHNAME_HEADER } from '@/lib/auth/guard';
import { hashForLookup } from '@/lib/security/encryption';
import { prismaTestClient } from '../helpers/db';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const prisma = prismaTestClient();
const TAG = `holds-${randomUUID().slice(0, 8)}`;
const SLUG = TAG;

let tenantId = '';
let operatorId = '';
let editorId = '';

async function member(role: Role, customRoleId?: string): Promise<string> {
    const email = `${TAG}-${randomUUID().slice(0, 6)}@example.test`;
    const user = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await prisma.tenantMembership.create({
        data: { tenantId, userId: user.id, role, status: MembershipStatus.ACTIVE, customRoleId },
    });
    return user.id;
}

/** A session whose CLAIMS always say ADMIN with nothing pending. */
function signedInAs(userId: string, claims: Record<string, unknown> = {}): void {
    auth.mockResolvedValue({ user: { id: userId, tenantId, role: 'ADMIN', mfaPending: false, ...claims } });
}

const api = (path: string, headers: Record<string, string> = {}) =>
    new NextRequest(`http://localhost:3000/api/t/${SLUG}${path}`, { headers });

const ctx = (req?: NextRequest) => getTenantCtx({ tenantSlug: SLUG }, req);

describeFn('getTenantCtx — session holds', () => {
    beforeAll(async () => {
        const tenant = await prisma.tenant.create({ data: { name: TAG, slug: SLUG } });
        tenantId = tenant.id;
        // The last-owner trigger wants one, and an OWNER is a realistic farm.
        await member(Role.OWNER);
        operatorId = await member(Role.MECHANISATOR);
        editorId = await member(Role.EDITOR);
    });

    beforeEach(() => {
        auth.mockReset();
        requestHeaders.clear();
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('carries the session behind the request, and leaves it unset when unknown', async () => {
        // Push registration links a phone to it, so a dropped value would
        // leave every phone unlinked with nothing failing.
        signedInAs(editorId, { userSessionId: 'session-1' });
        await expect(ctx(api('/journal'))).resolves.toMatchObject({ userSessionId: 'session-1' });
        signedInAs(editorId);
        expect((await ctx(api('/journal'))).userSessionId).toBeUndefined();
        expect((await ctx(api('/journal'))).confinedOperator).toBeUndefined();
    });

    describe('machine operator', () => {
        it('is refused another screen\'s API although the claim says ADMIN', async () => {
            signedInAs(operatorId);
            await expect(ctx(api('/journal'))).rejects.toMatchObject({ code: 'OPERATOR_SCOPE', status: 403 });
        });

        it.each(['/farm-tasks', '/field-operations/x', '/tasks', '/locations', '/locations/l1/parcels', '/map-markers'])(
            'keeps its own API %s',
            async (path) => {
                signedInAs(operatorId);
                await expect(ctx(api(path))).resolves.toMatchObject({ role: 'MECHANISATOR', confinedOperator: true });
            },
        );

        it('is sent from another page to My work, and keeps My work', async () => {
            signedInAs(operatorId);
            requestHeaders.set(REQUEST_PATHNAME_HEADER, `/t/${SLUG}/journal`);
            await expect(ctx()).rejects.toMatchObject({
                digest: expect.stringContaining(`/t/${SLUG}/my-work`),
            });

            requestHeaders.set(REQUEST_PATHNAME_HEADER, `/t/${SLUG}/my-work`);
            await expect(ctx()).resolves.toMatchObject({ role: 'MECHANISATOR' });
        });

        // The farm's code steps (#3798), by method, in the handler as at the Edge.
        it.each([
            ['POST', '/security/mfa/challenge/verify'],
            ['POST', '/security/mfa/enroll/start'],
            ['POST', '/security/mfa/enroll/verify'],
            ['GET', '/security/mfa/enroll'],
            ['HEAD', '/security/mfa/enroll'],
        ])('reaches the code step %s %s', async (method, path) => {
            signedInAs(operatorId);
            const req = new NextRequest(`http://localhost:3000/api/t/${SLUG}${path}`, { method });
            await expect(ctx(req)).resolves.toMatchObject({ role: 'MECHANISATOR' });
        });

        it.each([
            ['DELETE', '/security/mfa/enroll'],
            ['GET', '/security/mfa/policy'],
            ['PUT', '/security/mfa/policy'],
        ])('is refused %s %s, which is not a step towards presenting a code', async (method, path) => {
            signedInAs(operatorId);
            const req = new NextRequest(`http://localhost:3000/api/t/${SLUG}${path}`, { method });
            await expect(ctx(req)).rejects.toMatchObject({ code: 'OPERATOR_SCOPE', status: 403 });
        });

        it('reaches the code page and the set-up page in the layout resolver', async () => {
            signedInAs(operatorId);
            const page = () => getTenantServerContext({ tenantSlug: SLUG, userId: operatorId });
            for (const p of [`/t/${SLUG}/auth/mfa`, `/t/${SLUG}/security/mfa`]) {
                requestHeaders.set(REQUEST_PATHNAME_HEADER, p);
                await expect(page()).resolves.toMatchObject({ role: 'MECHANISATOR' });
            }
        });

        it('is refused when the path cannot be known', async () => {
            signedInAs(operatorId);
            await expect(ctx()).rejects.toMatchObject({ code: 'OPERATOR_SCOPE' });
        });

        it('is confined in the layout resolver too', async () => {
            const page = () => getTenantServerContext({ tenantSlug: SLUG, userId: operatorId });
            requestHeaders.set(REQUEST_PATHNAME_HEADER, `/t/${SLUG}/dashboard`);
            await expect(page()).rejects.toMatchObject({
                digest: expect.stringContaining(`/t/${SLUG}/my-work`),
            });
            requestHeaders.set(REQUEST_PATHNAME_HEADER, `/t/${SLUG}/field/task-1`);
            await expect(page()).resolves.toMatchObject({ role: 'MECHANISATOR' });
        });

        it('stays confined when a custom role is laid over the operator membership', async () => {
            const role = await prisma.tenantCustomRole.create({
                data: { tenantId, name: `${TAG}-r`, baseRole: Role.EDITOR, permissionsJson: {} },
            });
            const id = await member(Role.MECHANISATOR, role.id);
            signedInAs(id);
            await expect(ctx(api('/journal'))).rejects.toMatchObject({ code: 'OPERATOR_SCOPE' });
        });

        it('control: an EDITOR is not confined', async () => {
            signedInAs(editorId);
            await expect(ctx(api('/journal'))).resolves.toMatchObject({ role: 'EDITOR' });
            await expect(ctx()).resolves.toMatchObject({ role: 'EDITOR' });
        });
    });

    describe('access key, terms and age', () => {
        it.each([
            ['accessPending', 'ACCESS_KEY_REQUIRED'],
            ['termsPending', 'TERMS_ACCEPTANCE_REQUIRED'],
            ['agePending', 'AGE_CONFIRMATION_REQUIRED'],
        ])('%s is refused with %s, on the tenant and the slug-less resolver', async (claim, code) => {
            signedInAs(editorId, { [claim]: true });
            await expect(ctx(api('/journal'))).rejects.toMatchObject({ code, status: 403 });
            await expect(
                getLegacyCtx(new NextRequest('http://localhost:3000/api/notifications')),
            ).rejects.toMatchObject({ code });
            // Settled, the same person is let in.
            signedInAs(editorId, { [claim]: false });
            await expect(ctx(api('/journal'))).resolves.toMatchObject({ userId: editorId });
        });

        it('leaves the way to a second factor open, as the Edge does', async () => {
            signedInAs(editorId, { accessPending: true, termsPending: true, agePending: true });
            await expect(
                ctx(api('/security/mfa/challenge/verify')),
            ).resolves.toMatchObject({ userId: editorId });
        });
    });

    describe('an Authorization header that announces an API key', () => {
        it.each(['Bearer iflk_a b', 'Bearer iflk_', 'bearer  iflk_a, Bearer x'])(
            'is refused as a key and never read as the session: %p',
            async (authorization) => {
                signedInAs(editorId);
                await expect(ctx(api('/journal', { authorization }))).rejects.toMatchObject({ status: 401 });
            },
        );

        it('is refused on a person-scoped route too', async () => {
            signedInAs(editorId);
            const req = new NextRequest('http://localhost:3000/api/account/profile', {
                headers: { authorization: 'Bearer iflk_a b' },
            });
            await expect(getUserCtx(req)).rejects.toMatchObject({ code: 'API_KEY_NOT_PERSON_SCOPED' });
        });

        it('control: another bearer beside the session is ignored here', async () => {
            signedInAs(editorId);
            await expect(ctx(api('/journal', { authorization: 'Bearer something-else' })))
                .resolves.toMatchObject({ userId: editorId });
        });
    });
});
