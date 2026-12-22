/**
 * What an admin saves as an OIDC client secret is stored encrypted and never
 * comes back in an API response, on either route family and on any verb.
 *
 * The flag is on here; tenant SSO is OFF in production.
 */
jest.mock('@/lib/auth/tenant-sso-availability', () => ({
    isTenantSsoEnabled: async () => true,
    assertTenantSsoEnabled: async () => undefined,
}));

let mockCtx: unknown;
jest.mock('@/lib/security/permission-middleware', () => ({
    ...jest.requireActual('@/lib/security/permission-middleware'),
    requirePermission: (_key: string, handler: (req: unknown, args: unknown, ctx: unknown) => unknown) =>
        (req: unknown, args: unknown) => handler(req, args, mockCtx),
}));
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getLegacyCtx: async () => mockCtx,
}));

import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';
import { DB_AVAILABLE } from './db-helper';
import prisma from '@/lib/prisma';
import { makeRequestContext } from '../helpers/make-context';
import { signInConfigOf } from '@/lib/security/sso-provider-config';
import { SSO_SECRET_MASK } from '@/lib/security/sso-secret-mask';
import * as tenantRoute from '@/app/api/t/[tenantSlug]/sso/route';
import * as legacyRoute from '@/app/api/sso/route';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

type Handler = (req: NextRequest, args: { params: Promise<{ tenantSlug: string }> }) => Promise<Response>;

describeFn.each([
    ['tenant route', tenantRoute],
    ['legacy route', legacyRoute],
])('an OIDC client secret through the %s', (_name, route) => {
    const run = randomUUID().slice(0, 8);
    const SECRET = `fixture-secret-${run}`; // pragma: allowlist secret
    let tenantId: string;

    async function call(verb: 'GET' | 'POST' | 'PATCH', body?: unknown) {
        const handler = route[verb] as unknown as Handler;
        const res = await handler(
            new NextRequest('http://localhost:3000/api/t/x/sso', {
                method: verb,
                ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
            }),
            { params: Promise.resolve({ tenantSlug: 'x' }) },
        );
        return { status: res.status, text: await res.text() };
    }

    const form = (config: Record<string, unknown>, id?: string) => ({
        ...(id ? { id } : {}),
        name: 'IdP',
        type: 'OIDC',
        isEnabled: false,
        config: { issuer: 'https://idp.example.com', clientId: 'c', ...config },
    });
    const row = () => prisma.tenantIdentityProvider.findFirstOrThrow({ where: { tenantId } });

    beforeAll(async () => {
        const t = await prisma.tenant.create({ data: { name: `S ${run}`, slug: `sso-secret-${run}` } });
        tenantId = t.id;
        mockCtx = makeRequestContext('ADMIN', { tenantId });
    });
    beforeEach(() => {
        mockCtx = makeRequestContext('ADMIN', { tenantId });
    });

    it('is absent from the answer of every verb, and present to sign-in', async () => {
        const created = await call('POST', form({ clientSecret: SECRET }));
        expect(created.status).toBe(201);
        const id = (await row()).id;
        const answers = [
            created,
            await call('POST', form({ clientSecret: SSO_SECRET_MASK }, id)),
            await call('GET'),
            await call('PATCH', { id, action: 'enable' }),
            await call('PATCH', { id, action: 'disable' }),
            await call('PATCH', { id, action: 'unenforce' }),
        ];
        for (const a of answers) {
            expect(a.status).toBeLessThan(300);
            expect(a.text).toContain(SSO_SECRET_MASK);
            expect(a.text).not.toContain(SECRET);
            expect(a.text).not.toContain('secretEncrypted');
        }
        // Control: the value is really there, so its absence above means something.
        expect(signInConfigOf(await row()).clientSecret).toBe(SECRET);
    });

    it('is ciphertext at rest', async () => {
        const [raw] = await prisma.$queryRawUnsafe<Array<{ c: string; s: string }>>(
            `SELECT "configJson"::text AS c, "secretEncrypted" AS s FROM "TenantIdentityProvider" WHERE "tenantId" = $1`,
            tenantId,
        );
        expect(raw.c).not.toContain(SECRET);
        expect(raw.s).toMatch(/^v1:/);
    });

    it('survives a save that leaves it out, and is replaced by a new one', async () => {
        const { id } = await row();
        expect((await call('POST', form({}, id))).status).toBe(200);
        expect(signInConfigOf(await row()).clientSecret).toBe(SECRET);
        expect((await call('POST', form({ clientSecret: 'replacement' }, id))).status).toBe(200);
        expect(signInConfigOf(await row()).clientSecret).toBe('replacement');
    });

    it('a row saved in the old shape still signs in, and moves on its next save', async () => {
        const { id } = await row();
        await prisma.tenantIdentityProvider.update({
            where: { id },
            data: {
                secretEncrypted: null,
                configJson: { issuer: 'https://idp.example.com', clientId: 'c', clientSecret: SECRET },
            },
        });
        expect(signInConfigOf(await row()).clientSecret).toBe(SECRET);
        expect((await call('GET')).text).not.toContain(SECRET);
        await call('POST', form({ clientSecret: SSO_SECRET_MASK }, id));
        const moved = await row();
        expect(JSON.stringify(moved.configJson)).not.toContain(SECRET);
        expect(signInConfigOf(moved).clientSecret).toBe(SECRET);
    });

    it('a new provider without a secret is refused', async () => {
        expect((await call('POST', { ...form({}), name: 'Other' })).status).toBe(400);
        expect((await call('POST', { ...form({ clientSecret: SSO_SECRET_MASK }), name: 'Other' })).status).toBe(400);
    });
});
