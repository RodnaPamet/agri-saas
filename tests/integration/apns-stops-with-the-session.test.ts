/**
 * A phone stops receiving when the session that registered it ends.
 *
 * The app unregisters itself on «Изход», but not when its session was revoked
 * from another device, and not when it was signed out with no signal. So the
 * row names its session and the sender asks about it. These register through
 * the real usecase, end the session through the real one, and count what
 * reaches a local HTTP/2 server standing in for Apple.
 *
 * Every refusal is read beside another phone of the SAME person that still
 * receives, so "nothing arrived" cannot be a broken fixture.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import * as http2 from 'node:http2';
import type { AddressInfo } from 'node:net';

import { DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { saveApnsRegistration } from '@/app-layer/usecases/push-subscription';
import { revokeOwnSession } from '@/lib/security/session-tracker';
import {
    _clearApnsProviderToken,
    _resetApnsSessionsForTesting,
    _setApnsTargetForTesting,
    sendApnsToPerson,
    sendApnsToUser,
} from '@/lib/notifications/apns';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `apnsend-${randomUUID().slice(0, 8)}`;
const FARM_A = `${TAG}-a`;
const FARM_B = `${TAG}-b`;
const APNS_KEYS = ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC', 'APNS_PRIVATE_KEY'] as const;

const token = () => randomBytes(32).toString('hex');

describeFn('push follows the session that registered the phone', () => {
    let userId = '';
    let reached: string[] = [];
    const before = APNS_KEYS.map((k) => [k, process.env[k]] as const);
    const server = http2.createServer();
    server.on('stream', (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
        reached.push(String(headers[':path']).replace('/3/device/', ''));
        stream.resume();
        stream.on('end', () => {
            stream.respond({ ':status': 200 });
            stream.end();
        });
    });

    const ctx = (tenantId: string, userSessionId?: string) =>
        makeRequestContext('EDITOR', { userId, tenantId, tenantSlug: tenantId, userSessionId });

    async function signIn(over: { expiresAt?: Date } = {}): Promise<string> {
        const row = await prisma.userSession.create({
            data: {
                sessionId: randomUUID(),
                userId,
                // Signed in against farm A, whichever farm a send is about.
                tenantId: FARM_A,
                expiresAt: over.expiresAt ?? new Date(Date.now() + 86_400_000),
            },
            select: { sessionId: true },
        });
        return row.sessionId;
    }

    const register = (tenantId: string, deviceToken: string, sessionId?: string) =>
        saveApnsRegistration(ctx(tenantId, sessionId), { deviceToken, environment: 'production' });

    async function sendTo(farm: string | null): Promise<string[]> {
        reached = [];
        const payload = { title: 'т', body: 'б' };
        if (farm) await sendApnsToUser(ctx(farm), userId, payload);
        else await sendApnsToPerson(userId, payload);
        return [...reached].sort();
    }

    beforeAll(async () => {
        const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        process.env.APNS_KEY_ID = 'KEYID12345';
        process.env.APNS_TEAM_ID = 'TEAMID1234';
        process.env.APNS_TOPIC = 'bg.example.test';
        process.env.APNS_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
        _clearApnsProviderToken();
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        _setApnsTargetForTesting({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });

        for (const id of [FARM_A, FARM_B]) await prisma.tenant.create({ data: { id, name: id, slug: id } });
        userId = (await prisma.user.create({ data: { email: `${TAG}@example.test` }, select: { id: true } })).id;
    }, 60_000);

    afterEach(async () => {
        await prisma.pushSubscription.deleteMany({ where: { userId } });
        await prisma.userSession.deleteMany({ where: { userId } });
    });

    afterAll(async () => {
        _setApnsTargetForTesting(null);
        _resetApnsSessionsForTesting();
        _clearApnsProviderToken();
        for (const [k, v] of before) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await new Promise<void>((r) => server.close(() => r()));
    });

    it('a revoked phone stops in every farm; the other phone and an unlinked row do not', async () => {
        const [lost, kept, older] = [token(), token(), token()];
        const lostSession = await signIn();
        const keptSession = await signIn();
        for (const farm of [FARM_A, FARM_B]) {
            await register(farm, lost, lostSession);
            await register(farm, kept, keptSession);
        }
        // A registration from before the link existed.
        await register(FARM_A, older);

        expect(await sendTo(FARM_A)).toEqual([lost, kept, older].sort());
        expect(await sendTo(FARM_B)).toEqual([lost, kept].sort());
        expect(await sendTo(null)).toEqual([lost, kept, older].sort());

        await revokeOwnSession({ userId, sessionId: lostSession, reason: 'user:self' });

        expect(await sendTo(FARM_B)).toEqual([kept]);
        expect(await sendTo(FARM_A)).toEqual([kept, older].sort());
        expect(await sendTo(null)).toEqual([kept, older].sort());
        // And the rows are gone, not skipped for ever.
        expect(await prisma.pushSubscription.count({ where: { deviceToken: lost } })).toBe(0);
    });

    it('signing in again on the phone links it in every farm it was registered in', async () => {
        const phone = token();
        const first = await signIn();
        await register(FARM_A, phone, first);
        await register(FARM_B, phone, first);
        await revokeOwnSession({ userId, sessionId: first, reason: 'user:self' });

        const second = await signIn();
        await register(FARM_A, phone, second);

        expect(await sendTo(FARM_A)).toEqual([phone]);
        expect(await sendTo(FARM_B)).toEqual([phone]);

        await revokeOwnSession({ userId, sessionId: second, reason: 'user:self' });
        expect(await sendTo(FARM_B)).toEqual([]);
    });

    it('a session that is only past its idle date still receives', async () => {
        const phone = token();
        await register(FARM_A, phone, await signIn({ expiresAt: new Date(Date.now() - 86_400_000) }));
        expect(await sendTo(FARM_A)).toEqual([phone]);
    });

    it('re-registering without a known session keeps the stored link', async () => {
        const phone = token();
        const session = await signIn();
        await register(FARM_A, phone, session);
        await register(FARM_A, phone);
        await revokeOwnSession({ userId, sessionId: session, reason: 'user:self' });
        expect(await sendTo(FARM_A)).toEqual([]);
    });
});
