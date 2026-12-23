/**
 * The admin half of a farm's identity providers, against a real database: who
 * counts as the farm's way back in, and whose identity links an admin reaches.
 */
const mockTxt = new Map<string, string[][]>();
jest.mock('node:dns/promises', () => ({
    ...jest.requireActual('node:dns/promises'),
    Resolver: class {
        async resolveTxt(host: string) {
            const found = mockTxt.get(host);
            if (!found) throw new Error('ENOTFOUND');
            return found;
        }
    },
}));

import { randomUUID } from 'crypto';
import type { Role } from '@prisma/client';
import { DB_AVAILABLE } from './db-helper';
import prisma from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import {
    getIdentityLinks,
    setTenantSsoEnforced,
    unlinkIdentity,
    upsertTenantSsoConfig,
    verifyTenantSsoDomains,
} from '@/app-layer/usecases/sso';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const OIDC = { issuer: 'https://idp.example.com', clientId: 'c', clientSecret: 'fixture-value' };

async function farm() {
    const tag = randomUUID().slice(0, 8);
    const tenant = await prisma.tenant.create({ data: { name: `F ${tag}`, slug: `sso-admin-${tag}` } });
    const provider = await prisma.tenantIdentityProvider.create({
        data: { tenantId: tenant.id, type: 'OIDC', name: 'IdP', configJson: OIDC },
    });
    return { id: tenant.id, providerId: provider.id, ctx: makeRequestContext('ADMIN', { tenantId: tenant.id }) };
}

async function person(tenantId: string, role: Role, over: { password?: boolean; status?: 'ACTIVE' | 'REMOVED' } = {}) {
    const email = `p-${randomUUID()}@example.com`;
    const user = await prisma.user.create({
        data: {
            email,
            emailHash: hashForLookup(email),
            name: 'P',
            passwordHash: over.password ? 'not-a-real-hash' : null,
        },
    });
    await prisma.tenantMembership.create({
        data: { tenantId, userId: user.id, role, status: over.status ?? 'ACTIVE' },
    });
    return user.id;
}

describeFn('recording enforcement needs a way back in', () => {
    it.each<Role>(['OWNER', 'ADMIN'])('an active %s with a password is one', async (role) => {
        const f = await farm();
        await person(f.id, role, { password: true });
        await expect(setTenantSsoEnforced(f.ctx, f.providerId, true)).resolves.toMatchObject({ isEnforced: true });
    });

    it('somebody without a password, somebody who left and an editor are not', async () => {
        const f = await farm();
        await person(f.id, 'OWNER');
        await person(f.id, 'ADMIN', { password: true, status: 'REMOVED' });
        await person(f.id, 'EDITOR', { password: true });
        await expect(setTenantSsoEnforced(f.ctx, f.providerId, true)).rejects.toMatchObject({ status: 403 });
        // Saving the form is a second way to set the same flag.
        await expect(
            upsertTenantSsoConfig(f.ctx, {
                id: f.providerId, name: 'IdP', type: 'OIDC', isEnabled: true, isEnforced: true,
                emailDomains: [], config: OIDC, allowJitProvisioning: false, jitDefaultRole: 'READER',
            }),
        ).rejects.toMatchObject({ status: 403 });
        expect((await prisma.tenantIdentityProvider.findUniqueOrThrow({ where: { id: f.providerId } })).isEnforced).toBe(false);
    });
});

describeFn('identity links are read and removed in the admin\'s own farm', () => {
    it('another farm\'s link is neither listed nor removed', async () => {
        const [here, there] = [await farm(), await farm()];
        const userId = await person(here.id, 'READER');
        for (const f of [here, there]) {
            await prisma.userIdentityLink.create({
                data: {
                    userId, tenantId: f.id, providerId: f.providerId, externalSubject: randomUUID(),
                    emailAtLinkTime: 'p@example.com', emailAtLinkTimeHash: hashForLookup('p@example.com'),
                },
            });
        }
        const count = (tenantId: string) => prisma.userIdentityLink.count({ where: { userId, tenantId } });

        expect((await getIdentityLinks(here.ctx, userId)).map((l) => l.tenantId)).toEqual([here.id]);
        await unlinkIdentity(here.ctx, userId, there.providerId);
        expect(await count(there.id)).toBe(1);
        // Control: the same call removes this farm's own.
        await unlinkIdentity(here.ctx, userId, here.providerId);
        expect(await count(here.id)).toBe(0);
    });
});

describeFn('an email domain is proved by the record this farm was given', () => {
    const save = (f: Awaited<ReturnType<typeof farm>>, emailDomains: string[]) =>
        upsertTenantSsoConfig(f.ctx, {
            id: f.providerId, name: 'IdP', type: 'OIDC', isEnabled: true, isEnforced: false,
            emailDomains, config: OIDC, allowJitProvisioning: false, jitDefaultRole: 'READER',
        });
    const domains = () => [0, 1].map(() => `d-${randomUUID().slice(0, 8)}.example.com`);

    it('keeps the domains whose record is published, and lists the rest with theirs', async () => {
        const f = await farm();
        const [one, two] = domains();
        const saved = await save(f, [one, two]);
        expect(saved.verifiedDomains).toEqual([]);
        expect(saved.pendingDomains.map((d) => d.host)).toEqual([`_agrent-sso.${one}`, `_agrent-sso.${two}`]);

        // Among other records, and in chunks, as DNS delivers a long value.
        const { host, value } = saved.pendingDomains[0];
        mockTxt.set(host, [['v=spf1 -all'], [value.slice(0, 10), value.slice(10)]]);
        const checked = await verifyTenantSsoDomains(f.ctx, f.providerId);
        expect(checked.verifiedDomains).toEqual([one]);
        expect(checked.pendingDomains.map((d) => d.domain)).toEqual([two]);

        // Taking the domain off the list drops the proof with it.
        mockTxt.clear();
        await save(f, [two]);
        expect((await save(f, [one, two])).verifiedDomains).toEqual([]);
    });

    it('another farm\'s record is not this farm\'s proof', async () => {
        const [here, there] = [await farm(), await farm()];
        const [one] = domains();
        await save(here, [one]);
        const theirs = (await save(there, [one])).pendingDomains[0];
        mockTxt.set(theirs.host, [[theirs.value]]);
        expect((await verifyTenantSsoDomains(here.ctx, here.providerId)).verifiedDomains).toEqual([]);
        expect((await verifyTenantSsoDomains(there.ctx, there.providerId)).verifiedDomains).toEqual([one]);
    });

    it('only an admin may ask, and only about their own farm', async () => {
        const [here, there] = [await farm(), await farm()];
        await expect(
            verifyTenantSsoDomains(makeRequestContext('EDITOR', { tenantId: here.id }), here.providerId),
        ).rejects.toMatchObject({ status: 403 });
        await expect(verifyTenantSsoDomains(here.ctx, there.providerId)).rejects.toMatchObject({ status: 404 });
    });
});
