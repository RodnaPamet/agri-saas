/**
 * Access keys against the real database (#3463, owner 2026-12-08).
 *
 * What a mock could not show: a key spent once and only once under a race,
 * the claim every hand-minted token carries read from the real column, an
 * accepted invitation letting a new account in, and a revoked key refused.
 * Synthetic addresses only.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import {
    generateAccessKeys,
    listAccessKeys,
    redeemAccessKey,
    revokeAccessKey,
} from '@/app-layer/usecases/access-keys';
import { redeemPendingInvitesByEmail } from '@/app-layer/usecases/tenant-invites';
import { buildSessionClaims } from '@/auth';
import { hashForLookup } from '@/lib/security/encryption';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const TENANT = `ak-${TAG}`;
const users: string[] = [];
const keyIds: string[] = [];

async function makeUser(label: string, accessGrantedAt: Date | null): Promise<string> {
    const email = `access-${label}-${TAG}@example.test`;
    const user = await db.user.create({
        data: { email, emailHash: hashForLookup(email), accessGrantedAt },
        select: { id: true },
    });
    users.push(user.id);
    return user.id;
}

async function makeKeys(count: number, actor: string) {
    const made = await generateAccessKeys({ count, note: `test ${TAG}`, actorUserId: actor });
    keyIds.push(...made.map((k) => k.id));
    return made;
}

describe('access keys — execution status', () => {
    it('reports whether the DB-backed assertions ran', () => {
        if (!DB_AVAILABLE) {
            console.warn('\n[access-keys] SKIPPED — no database reachable. NOT verified: spending, the race, the claim, invitations.\n');
        }
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('access keys — real database', () => {
    let admin = '';

    beforeAll(async () => {
        admin = await makeUser('admin', new Date());
    });

    afterAll(async () => {
        // The keys only: the farm and people are tagged rows the audit chain
        // refers to (append-only), and the run's database is cleared anyway.
        await db.accessKey.deleteMany({ where: { id: { in: keyIds } } });
        await db.$disconnect();
    });

    it('a batch is made, listed, and every key is free', async () => {
        const made = await makeKeys(3, admin);
        expect(made).toHaveLength(3);
        const listed = (await listAccessKeys()).filter((k) => keyIds.includes(k.id));
        expect(listed).toHaveLength(3);
        for (const k of listed) {
            expect(k.code).toMatch(/^AGR-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
            expect(k.usedAt).toBeNull();
            expect(k.revokedAt).toBeNull();
            expect(k.note).toBe(`test ${TAG}`);
        }
    });

    it('a new account spends a key, is let in, and the key shows who and when', async () => {
        const [key] = await makeKeys(1, admin);
        const person = await makeUser('new', null);

        const before = await buildSessionClaims({ userId: person, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(before?.accessPending).toBe(true);

        expect(await redeemAccessKey({ userId: person, code: key.code })).toBe('granted');

        const after = await buildSessionClaims({ userId: person, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(after?.accessPending).toBe(false);
        const row = (await listAccessKeys()).find((k) => k.id === key.id);
        expect(row?.usedAt).not.toBeNull();
        expect(row?.usedByEmail).toBe(`access-new-${TAG}@example.test`);
    });

    it('a spent key lets nobody else in; the account already in spends nothing', async () => {
        const [key, spare] = await makeKeys(2, admin);
        const first = await makeUser('first', null);
        const second = await makeUser('second', null);
        expect(await redeemAccessKey({ userId: first, code: key.code })).toBe('granted');
        expect(await redeemAccessKey({ userId: second, code: key.code })).toBe('invalid');
        expect(await redeemAccessKey({ userId: first, code: spare.code })).toBe('already');
        const spareRow = (await listAccessKeys()).find((k) => k.id === spare.id);
        expect(spareRow?.usedAt).toBeNull();
    });

    it('two people racing for one key: exactly one gets in', async () => {
        const [key] = await makeKeys(1, admin);
        const racers = await Promise.all(Array.from({ length: 5 }, (_, i) => makeUser(`race${i}`, null)));
        const outcomes = await Promise.all(racers.map((userId) => redeemAccessKey({ userId, code: key.code })));
        expect(outcomes.filter((o) => o === 'granted')).toHaveLength(1);
        expect(outcomes.filter((o) => o === 'invalid')).toHaveLength(4);
    });

    it('a revoked key is refused; a used one cannot be revoked', async () => {
        const [revoked, used] = await makeKeys(2, admin);
        expect(await revokeAccessKey({ id: revoked.id, actorUserId: admin })).toBe('revoked');
        expect(await revokeAccessKey({ id: revoked.id, actorUserId: admin })).toBe('already');
        const person = await makeUser('revoked', null);
        expect(await redeemAccessKey({ userId: person, code: revoked.code })).toBe('invalid');

        expect(await redeemAccessKey({ userId: person, code: used.code })).toBe('granted');
        expect(await revokeAccessKey({ id: used.id, actorUserId: admin })).toBe('spent');
        expect(await revokeAccessKey({ id: 'no-such-key', actorUserId: admin })).toBe('not_found');
    });

    it('an unknown code is refused like any other bad key', async () => {
        const person = await makeUser('unknown', null);
        expect(await redeemAccessKey({ userId: person, code: 'AGR-2222-2222' })).toBe('invalid');
    });

    it('an account that existed before keys is not held (the backfill)', async () => {
        const old = await makeUser('old', new Date('2026-01-01'));
        const claims = await buildSessionClaims({ userId: old, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(claims?.accessPending).toBe(false);
    });

    it('a MECHANISATOR invitation lets a new account in, with no key', async () => {
        await db.tenant.create({ data: { id: TENANT, name: `Farm ${TAG}`, slug: TENANT } });
        const invitee = await makeUser('invitee', null);
        await db.tenantInvite.create({
            data: {
                tenantId: TENANT,
                email: `access-invitee-${TAG}@example.test`,
                role: 'MECHANISATOR',
                token: `tok-${TAG}`,
                invitedById: admin,
                expiresAt: new Date(Date.now() + 86_400_000),
            },
        });
        const redeemed = await redeemPendingInvitesByEmail({
            userId: invitee,
            userEmail: `access-invitee-${TAG}@example.test`,
        });
        expect(redeemed).toHaveLength(1);
        const claims = await buildSessionClaims({ userId: invitee, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(claims?.accessPending).toBe(false);
    });

    it('control: an invitation does not move an earlier grant', async () => {
        const at = new Date('2026-03-03T03:03:03Z');
        const person = await makeUser('earlier', at);
        await db.tenantInvite.create({
            data: {
                tenantId: TENANT,
                email: `access-earlier-${TAG}@example.test`,
                role: 'EDITOR',
                token: `tok2-${TAG}`,
                invitedById: admin,
                expiresAt: new Date(Date.now() + 86_400_000),
            },
        });
        await redeemPendingInvitesByEmail({ userId: person, userEmail: `access-earlier-${TAG}@example.test` });
        const row = await db.user.findUnique({ where: { id: person }, select: { accessGrantedAt: true } });
        expect(row?.accessGrantedAt?.toISOString()).toBe(at.toISOString());
    });

    it('an invitation as anything but MECHANISATOR still asks for a key', async () => {
        const editor = await makeUser('editor-invitee', null);
        await db.tenantInvite.create({
            data: {
                tenantId: TENANT,
                email: `access-editor-invitee-${TAG}@example.test`,
                role: 'EDITOR',
                token: `tok3-${TAG}`,
                invitedById: admin,
                expiresAt: new Date(Date.now() + 86_400_000),
            },
        });
        const redeemed = await redeemPendingInvitesByEmail({
            userId: editor,
            userEmail: `access-editor-invitee-${TAG}@example.test`,
        });
        expect(redeemed).toHaveLength(1);
        const claims = await buildSessionClaims({ userId: editor, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(claims?.accessPending).toBe(true);
    });

    it('a mechanisator added any other way (SCIM, SSO, an admin) is not held', async () => {
        const member = await makeUser('mech', null);
        await db.tenantMembership.create({ data: { tenantId: TENANT, userId: member, role: 'MECHANISATOR', status: 'ACTIVE' } });
        const claims = await buildSessionClaims({ userId: member, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(claims?.accessPending).toBe(false);
    });

    it('anyone else added that way is held: same rule however they joined', async () => {
        const member = await makeUser('member', null);
        await db.tenantMembership.create({ data: { tenantId: TENANT, userId: member, role: 'OWNER', status: 'ACTIVE' } });
        const claims = await buildSessionClaims({ userId: member, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(claims?.accessPending).toBe(true);
    });

    it('control: a DEACTIVATED mechanisator lets nobody in', async () => {
        const former = await makeUser('former', null);
        await db.tenantMembership.create({ data: { tenantId: TENANT, userId: former, role: 'MECHANISATOR', status: 'DEACTIVATED' } });
        const claims = await buildSessionClaims({ userId: former, tenantId: null, userSessionId: 's', mfa: 'inherit-satisfied' });
        expect(claims?.accessPending).toBe(true);
    });
});
