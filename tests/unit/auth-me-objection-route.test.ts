/**
 * `GET /api/auth/me` tells a suspended person's phone how to object (#3863).
 *
 * The phone shows its suspended screen from this one refusal, so the contact
 * has to be in it. The answer comes from the same function as `/suspended`,
 * and it is absent whenever nobody would read an objection.
 */
const auth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => auth() }));
const findUnique = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = { user: { findUnique: (a: unknown) => findUnique(a) } };
    return { __esModule: true, default: client, prisma: client };
});
jest.mock('@/lib/redis', () => ({ getRedis: () => null }));
let contacts: { DSA_CONTACT_EMAIL?: string; PRIVACY_CONTACT_EMAIL?: string } = {};
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    // `env` is a Proxy with no own keys, so spreading it would empty it.
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get: (target, prop) =>
                prop === 'DSA_CONTACT_EMAIL' || prop === 'PRIVACY_CONTACT_EMAIL'
                    ? contacts[prop]
                    : target[prop as string],
        }),
    };
});

import { NextRequest } from 'next/server';

import { GET } from '@/app/api/auth/me/route';

async function refused(row: Record<string, unknown>) {
    auth.mockResolvedValue({ user: { id: 'u-1' } });
    findUnique.mockResolvedValue({
        id: 'u-1', email: 'farmer@example.test', name: null, image: null, bottomTabOrder: null,
        deletionRequestedAt: null, deletionRequestedBy: null, terminatedAt: null, pseudonymisedAt: null,
        suspendedAt: new Date('2026-12-20T08:00:00Z'), tenantMemberships: [], ...row,
    });
    const res = await GET(new NextRequest('https://app.agrent.bg/api/auth/me'), { params: Promise.resolve({}) });
    const body = (await res.json()) as { error?: { code?: string; params?: Record<string, unknown> } };
    expect(res.status).toBe(403);
    expect(body.error?.code).toBe('ACCOUNT_SUSPENDED');
    return body.error?.params;
}

const DSA = { DSA_CONTACT_EMAIL: 'dsa-point@example.test' };
const PRIVACY = { PRIVACY_CONTACT_EMAIL: 'privacy-point@example.test' };

it('names the published address when there is one', async () => {
    contacts = { ...DSA, ...PRIVACY };
    expect(await refused({})).toEqual({ objection: 'write', objectionAddress: DSA.DSA_CONTACT_EMAIL });
});

it('says a reply is read, and gives no address, when only that is true', async () => {
    contacts = PRIVACY;
    expect(await refused({})).toEqual({ objection: 'reply' });
});

it('says nothing when nobody would read it', async () => {
    contacts = {};
    expect(await refused({})).toBeUndefined();
});

it('rides beside `erasesAt` for a deletion the person asked for themselves', async () => {
    contacts = DSA;
    expect(await refused({ deletionRequestedAt: new Date('2026-12-01T08:00:00Z'), deletionRequestedBy: 'SELF' }))
        .toEqual({
            objection: 'write',
            objectionAddress: DSA.DSA_CONTACT_EMAIL,
            erasesAt: '2026-12-31T08:00:00.000Z',
        });
});

it('a closed account can object too, and still gets no `erasesAt`', async () => {
    contacts = DSA;
    const at = new Date('2026-12-01T08:00:00Z');
    expect(await refused({ deletionRequestedAt: at, deletionRequestedBy: 'MODERATION', terminatedAt: at }))
        .toEqual({ objection: 'write', objectionAddress: DSA.DSA_CONTACT_EMAIL });
});

it('an erased account gets neither', async () => {
    contacts = DSA;
    expect(await refused({ suspendedAt: null, pseudonymisedAt: new Date() })).toBeUndefined();
});
