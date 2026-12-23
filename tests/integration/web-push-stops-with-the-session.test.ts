/**
 * A browser's push alerts belong to the person and session that switched them
 * on.
 *
 * The browser half of `apns-stops-with-the-session.test.ts`. These register
 * through the real usecase, end sessions through the real functions, and count
 * the endpoints a send reaches. Only the network hop is replaced.
 *
 * Every refusal is read beside another browser of the SAME person that still
 * receives, so "nothing arrived" cannot be a broken fixture.
 */
import { randomUUID } from 'node:crypto';

const reached: string[] = [];
jest.mock('@/lib/security/safe-fetch', () => ({
    ...jest.requireActual('@/lib/security/safe-fetch'),
    fetchPublicUrl: async (url: string) => {
        reached.push(url);
        return new Response(null, { status: 201 });
    },
}));
jest.mock('node:dns/promises', () => ({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
}));
jest.mock('web-push', () => ({
    __esModule: true,
    setVapidDetails: () => undefined,
    generateRequestDetails: (sub: { endpoint: string }, payload: string) => ({
        method: 'POST',
        headers: {},
        body: Buffer.from(payload),
        endpoint: sub.endpoint,
    }),
}));
jest.mock('@/env', () => {
    const { env } = jest.requireActual('@/env') as { env: Record<string, unknown> };
    const vapid: Record<string, string> = { VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv' };
    // `env` is a Proxy with no own keys, so it is wrapped rather than spread.
    return { env: new Proxy(env, { get: (t, k) => vapid[k as string] ?? Reflect.get(t, k) }) };
});

import { DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { savePushSubscription, syncWebPushDevice } from '@/app-layer/usecases/push-subscription';
import { revokeOwnSession, verifyAndTouchSession } from '@/lib/security/session-tracker';
import { sendWebPushToPerson, sendWebPushToUser } from '@/lib/notifications/web-push';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `webpush-${randomUUID().slice(0, 8)}`;
const FARM_A = `${TAG}-a`;
const FARM_B = `${TAG}-b`;

const browser = () => `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;

describeFn('web push follows the session that switched it on', () => {
    let me = '';
    let other = '';

    const ctx = (userId: string, tenantId: string, userSessionId?: string) =>
        makeRequestContext('EDITOR', { userId, tenantId, tenantSlug: tenantId, userSessionId });
    const person = (userId: string, userSessionId?: string) => ({
        userId, userSessionId, requestId: 'r', email: `${userId}@example.test`,
    });

    async function signIn(userId: string, expiresAt = new Date(Date.now() + 86_400_000)): Promise<string> {
        const row = await prisma.userSession.create({
            data: { sessionId: randomUUID(), userId, tenantId: FARM_A, expiresAt },
            select: { sessionId: true },
        });
        return row.sessionId;
    }

    const register = (userId: string, farm: string, endpoint: string, sessionId?: string) =>
        savePushSubscription(ctx(userId, farm, sessionId), { endpoint, p256dh: 'k', auth: 'a' });

    async function sendTo(userId: string, farm: string | null): Promise<string[]> {
        reached.length = 0;
        const payload = { title: 'т', body: 'б' };
        if (farm) await sendWebPushToUser(ctx(userId, farm), userId, payload);
        else await sendWebPushToPerson(userId, payload);
        return [...reached].sort();
    }

    const rows = (endpoint: string) => prisma.pushSubscription.count({ where: { endpoint } });

    beforeAll(async () => {
        for (const id of [FARM_A, FARM_B]) await prisma.tenant.create({ data: { id, name: id, slug: id } });
        [me, other] = await Promise.all(
            ['me', 'other'].map(async (n) =>
                (await prisma.user.create({ data: { email: `${TAG}-${n}@example.test` }, select: { id: true } })).id,
            ),
        );
    }, 60_000);

    afterEach(async () => {
        await prisma.pushSubscription.deleteMany({ where: { userId: { in: [me, other] } } });
        await prisma.userSession.deleteMany({ where: { userId: { in: [me, other] } } });
    });

    it('a signed-out browser stops in every farm; another browser and an unlinked row do not', async () => {
        const [left, kept, older] = [browser(), browser(), browser()];
        const leftSession = await signIn(me);
        const keptSession = await signIn(me);
        for (const farm of [FARM_A, FARM_B]) {
            await register(me, farm, left, leftSession);
            await register(me, farm, kept, keptSession);
        }
        await register(me, FARM_A, older);

        expect(await sendTo(me, FARM_A)).toEqual([left, kept, older].sort());
        expect(await sendTo(me, null)).toEqual([left, kept, older].sort());

        await revokeOwnSession({ userId: me, sessionId: leftSession, reason: 'user:self' });

        expect(await sendTo(me, FARM_B)).toEqual([kept]);
        expect(await sendTo(me, null)).toEqual([kept, older].sort());
        expect(await rows(left)).toBe(0);
    });

    it('a session whose row is gone counts as ended', async () => {
        const mine = browser();
        await register(me, FARM_A, mine, 'no-such-session');
        expect(await sendTo(me, FARM_A)).toEqual([]);
        expect(await rows(mine)).toBe(0);
    });

    it('a browser whose session ran out is paused, and resumes when the SAME person signs in', async () => {
        const mine = browser();
        const first = await signIn(me);
        await register(me, FARM_A, mine, first);
        expect(await sendTo(me, FARM_A)).toEqual([mine]);

        // Past its date and not opened since: already silent, and kept.
        await prisma.userSession.update({
            where: { sessionId: first },
            data: { expiresAt: new Date(Date.now() - 1_000) },
        });
        expect(await sendTo(me, FARM_A)).toEqual([]);
        expect(await rows(mine)).toBe(1);

        // Opened: the session check signs it out with `policy:expired`.
        expect((await verifyAndTouchSession(first)).revoked).toBe(true);
        expect(await sendTo(me, FARM_A)).toEqual([]);
        expect(await sendTo(me, null)).toEqual([]);
        expect(await rows(mine)).toBe(1);

        const second = await signIn(me);
        expect(await syncWebPushDevice(person(me, second), mine)).toEqual({ farms: [FARM_A] });
        expect(await sendTo(me, FARM_A)).toEqual([mine]);
    });

    it('switching alerts on hands the browser over', async () => {
        const shared = browser();
        const elsewhere = browser();
        await register(other, FARM_B, shared, await signIn(other));
        await register(other, FARM_B, elsewhere, await signIn(other));

        await register(me, FARM_A, shared, await signIn(me));

        expect(await sendTo(other, null)).toEqual([elsewhere]);
        expect(await sendTo(me, null)).toEqual([shared]);
    });

    it('opening the app on somebody else’s browser removes their row and creates none', async () => {
        const shared = browser();
        // From before rows named a session.
        await register(other, FARM_A, shared);

        expect(await syncWebPushDevice(person(me, await signIn(me)), shared)).toEqual({ farms: [] });
        expect(await rows(shared)).toBe(0);
    });

    it('opening the app links an older row, so the next sign-out stops it', async () => {
        const mine = browser();
        await register(me, FARM_A, mine);
        const session = await signIn(me);
        expect(await syncWebPushDevice(person(me, session), mine)).toEqual({ farms: [FARM_A] });
        expect(await sendTo(me, FARM_A)).toEqual([mine]);

        await revokeOwnSession({ userId: me, sessionId: session, reason: 'user:self' });
        expect(await sendTo(me, FARM_A)).toEqual([]);
    });
});
