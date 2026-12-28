/**
 * #3794: `User` holds the current AI switches, `AiConsentEvent` holds every
 * change. Against the real database, because the parts that matter are the
 * transaction, the row lock and the policy: a change and its history row land
 * together or not at all, two taps at once are one change, and a request's
 * database role reads nothing.
 */
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { eraseDue } from '../helpers/erase-due';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';
import {
    AI_CONSENT_VERSION,
    recordAiConsent,
    recordExtraDataConsent,
    withdrawAiConsent,
    withdrawExtraDataConsent,
} from '@/lib/legal/ai-consent';
import { runInUserContext } from '@/lib/db-context';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

describeFn('AI consent history', () => {
    let prisma: PrismaClient;
    let userId = '';

    const newUser = async () => {
        const email = `aich-${randomUUID()}@example.test`;
        return (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    };
    const history = async (id = userId) =>
        (await prisma.aiConsentEvent.findMany({ where: { userId: id }, orderBy: [{ createdAt: 'asc' }, { switch: 'asc' }] }))
            .map((e) => `${e.switch} ${e.on ? 'on' : 'off'} ${e.version} ${e.client}`);

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });
    beforeEach(async () => { userId = await newUser(); });
    afterAll(async () => { await prisma.$disconnect(); });

    it('each verb adds one row per switch it changed, and none when it changed nothing', async () => {
        const V = AI_CONSENT_VERSION;
        const step = async (act: () => Promise<unknown>) => {
            const before = (await history()).length;
            await act();
            return (await history()).slice(before);
        };
        const agree = (extraData: boolean) => () => recordAiConsent(userId, { extraData, client: 'ios' });

        expect(await step(() => withdrawAiConsent(userId, 'web'))).toEqual([]);
        expect(await step(agree(false))).toEqual([`AI on ${V} ios`]);
        expect(await step(agree(false))).toEqual([]);
        expect(await step(() => recordExtraDataConsent(userId, 'web'))).toEqual([`EXTRA_DATA on ${V} web`]);
        expect(await step(() => recordExtraDataConsent(userId, 'web'))).toEqual([]);
        expect(await step(agree(false))).toEqual([`EXTRA_DATA off ${V} ios`]);
        expect(await step(() => withdrawExtraDataConsent(userId, null))).toEqual([]);
        expect(await step(agree(true))).toEqual([`EXTRA_DATA on ${V} ios`]);
        expect(await step(() => withdrawExtraDataConsent(userId, null))).toEqual([`EXTRA_DATA off ${V} null`]);
        await agree(true)();
        const off = await step(() => withdrawAiConsent(userId, 'web'));
        expect(off.sort()).toEqual([`AI off ${V} web`, `EXTRA_DATA off ${V} web`]);
        // Refused, so nothing is recorded.
        await expect(recordExtraDataConsent(userId, 'web')).rejects.toMatchObject({ code: 'AI_CONSENT_REQUIRED' });
        expect(await step(() => withdrawAiConsent(userId, 'web'))).toEqual([]);
    });

    it('ten taps at once are one change', async () => {
        await Promise.all(Array.from({ length: 10 }, () => recordAiConsent(userId, { extraData: true, client: 'web' })));
        expect(await history()).toHaveLength(2);
    });

    it('the time is taken once the row is held, so the history is in the order things happened', async () => {
        // Somebody else holds the person's row while they agree.
        let release = () => {};
        const held = new Promise<void>((r) => { release = r; });
        let locked = () => {};
        const isLocked = new Promise<void>((r) => { locked = r; });
        const other = prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
            locked();
            await held;
        });
        await isLocked;
        const agreeing = recordAiConsent(userId, { extraData: true, client: 'web' });
        await new Promise((r) => setTimeout(r, 400));
        const releasedAt = Date.now();
        release();
        await Promise.all([other, agreeing]);

        const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
        const rows = await prisma.aiConsentEvent.findMany({ where: { userId } });
        expect(user.aiConsentAt!.getTime()).toBeGreaterThanOrEqual(releasedAt);
        // One moment, wherever it is read.
        expect(rows.map((r) => r.createdAt)).toEqual([user.aiConsentAt, user.aiExtraDataConsentAt]);
    });

    it('stays when the account is erased, and an erased account records nothing more', async () => {
        await recordAiConsent(userId, { extraData: true, client: 'ios' });
        const before = await history();
        expect(before).toHaveLength(2);
        expect((await eraseDue(userId)).applied).toBe(true);
        expect(await history()).toEqual(before);

        // A request already past the session check when the erasure committed.
        for (const late of [
            () => recordAiConsent(userId, { extraData: false, client: 'ios' }),
            () => withdrawAiConsent(userId, 'ios'),
            () => withdrawExtraDataConsent(userId, 'ios'),
        ]) await expect(late()).rejects.toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
        expect(await history()).toEqual(before);
        const row = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { aiConsentAt: true } });
        expect(row.aiConsentAt).toBeNull();
    });

    it('a history row that cannot be written undoes the change', async () => {
        const name = `aich_${randomUUID().slice(0, 8)}`;
        // Refuses this person's rows only, so nothing else in the database is affected.
        await prisma.$executeRawUnsafe(
            `ALTER TABLE "AiConsentEvent" ADD CONSTRAINT "${name}" CHECK ("userId" <> '${userId}')`,
        );
        try {
            await expect(recordAiConsent(userId, { extraData: true, client: 'web' })).rejects.toThrow();
            const row = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { aiConsentAt: true } });
            expect(row.aiConsentAt).toBeNull();
        } finally {
            await prisma.$executeRawUnsafe(`ALTER TABLE "AiConsentEvent" DROP CONSTRAINT "${name}"`);
        }
        // Control: the same call goes through once the row can be written.
        await recordAiConsent(userId, { extraData: true, client: 'web' });
        expect(await history()).toHaveLength(2);
    });

    it('a request role reads and writes nothing, not even the person\'s own rows', async () => {
        await recordAiConsent(userId, { extraData: false, client: 'web' });
        expect(await history()).toHaveLength(1);
        const ctx = { requestId: 'aich', userId } as Parameters<typeof runInUserContext>[0];
        expect(await runInUserContext(ctx, (db) => db.aiConsentEvent.count({ where: { userId } }))).toBe(0);
        await expect(runInUserContext(ctx, (db) =>
            db.aiConsentEvent.create({ data: { userId, switch: 'AI', on: true, version: 'x' } }),
        )).rejects.toThrow(/row-level security/i);
    });

    it('the export carries the person\'s own history and nobody else\'s', async () => {
        const other = await newUser();
        await recordAiConsent(other, { extraData: true, client: 'ios' });
        await recordAiConsent(userId, { extraData: false, client: 'web' });
        const { aiConsentHistory } = await exportPersonalData(userId);
        expect(aiConsentHistory.rows).toEqual([
            expect.objectContaining({ switch: 'AI', on: true, version: AI_CONSENT_VERSION, client: 'web' }),
        ]);
    });
});
