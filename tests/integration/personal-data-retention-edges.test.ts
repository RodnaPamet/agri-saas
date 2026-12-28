/**
 * Edges of the personal-data retention sweep that a plausible mistake would
 * cross without the main suite noticing (screening of #3811, 2026-12-22).
 *
 *   - A chunk that throws keeps the count of the chunks already committed.
 *   - An unrevoked expired session an iPhone still receives through stays;
 *     the same session revoked, or linked from a WEB row only, goes.
 *   - An unrevoked session expired yesterday stays.
 *   - A recently FAILED mail stays: its last activity is the LATER of
 *     `createdAt` and `sendAfter` (GREATEST, not LEAST).
 *   - Each flag changes its own kind and no other.
 *   - A superseded memory fact is selected.
 *   - With every flag off, no write statement runs at all.
 */
const mockFlag = jest.fn<Promise<boolean>, [string, string | null]>();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => mockFlag(key, userId),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { RETENTION_FLAGS, runPersonalDataRetention } from '@/app-layer/jobs/personal-data-retention';
import { encryptField, hashForLookup } from '@/lib/security/encryption';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const tenantId = `t-pde-${SFX}`;
const userId = `u-pde-${SFX}`;
const NOW = new Date();
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const monthsAgo = (m: number) => { const x = new Date(NOW); x.setUTCMonth(x.getUTCMonth() - m); return x; };
let seq = 0;
const key = (k: string) => `${k}-${SFX}-${++seq}`;

async function session(data: { revokedAt?: Date; expiresAt: Date }) {
    const sessionId = key('s');
    const { id } = await db.userSession.create({ data: { sessionId, userId, tenantId, ...data } });
    return { id, sessionId };
}
async function outbox(status: string, at: { createdAt: Date; sendAfter: Date; sentAt?: Date }) {
    const id = key('nob');
    await db.$executeRawUnsafe(
        `INSERT INTO "NotificationOutbox"("id","tenantId","type","toEmail","subject","bodyText","dedupeKey","status","createdAt","sendAfter","sentAt")
         VALUES ($1,$2,'TASK_ASSIGNED'::"EmailNotificationType",'x@example.test','s','b',$3,$4::"EmailOutboxStatus",$5,$6,$7)`,
        id, tenantId, key('dk'), status, at.createdAt, at.sendAfter, at.sentAt ?? null,
    );
    return id;
}
async function aiUsage(createdAt: Date) {
    return (await db.aiUsageEvent.create({
        data: { tenantId, userId, task: 'assistant', model: 'm', backend: 'b', promptTokens: 1,
            completionTokens: 2, totalTokens: 3, costMicros: 1, promptHash: 'h', createdAt },
    })).id;
}
async function push(platform: 'IOS' | 'WEB', userSessionId: string) {
    await db.pushSubscription.create({
        data: platform === 'IOS'
            ? { tenantId, userId, platform, deviceToken: key('tok'), apnsEnvironment: 'PRODUCTION', userSessionId }
            : { tenantId, userId, platform, endpoint: `https://push.example.test/${key('e')}`, p256dh: 'p', auth: 'a', userSessionId },
    });
}
const count = async (table: string, id: string) => Number((await db.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n FROM "${table}" WHERE id = $1`, id,
))[0]!.n);
const only = (flag: string) => mockFlag.mockImplementation(async (k) => k === flag);

/** `db`, with every `$executeRaw` counted; `throwOn` fails one by its ordinal. */
function counting(throwOn?: { table: string; nth: number }) {
    const calls: string[] = [];
    const proxy = new Proxy(db, {
        get(target, prop, recv) {
            const v = Reflect.get(target, prop, recv);
            if (prop !== '$executeRaw') return v;
            return (q: unknown, ...rest: unknown[]) => {
                const sql = String((q as { sql?: string })?.sql ?? '');
                calls.push(sql);
                if (throwOn && sql.includes(`"${throwOn.table}"`)
                    && calls.filter((c) => c.includes(`"${throwOn.table}"`)).length === throwOn.nth) {
                    throw new Error('boom');
                }
                return (v as (...a: unknown[]) => unknown).call(target, q, ...rest);
            };
        },
    });
    return { proxy, calls };
}

describeFn('personal-data retention: the edges', () => {
    beforeAll(async () => {
        await db.$executeRawUnsafe(
            `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,'Farm',$2,NOW())`, tenantId, `pde-${SFX}`,
        );
        const email = `pde-${SFX}@example.test`;
        await db.$executeRawUnsafe(
            `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt") VALUES ($1,$2,$3,NOW())`,
            userId, encryptField(email), hashForLookup(email),
        );
    });

    afterEach(() => mockFlag.mockReset());

    afterAll(async () => {
        if (DB_AVAILABLE) {
            for (const t of ['PushSubscription', 'UserSession', 'NotificationOutbox', 'AiUsageEvent', 'AssistantConversation']) {
                await db.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, tenantId);
            }
            await db.$executeRawUnsafe(`DELETE FROM "AssistantMemoryFact" WHERE "userId" = $1`, userId);
            await db.$executeRawUnsafe(`DELETE FROM "Conversation" WHERE "initiatedByUserId" = $1`, userId);
            await db.$executeRawUnsafe(`DELETE FROM "NoticeScore" WHERE "reportId" LIKE $1`, `cr-${SFX}-%`);
            await db.$executeRawUnsafe(`DELETE FROM "User" WHERE id = $1`, userId);
            await db.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, tenantId);
        }
        await db.$disconnect();
    });

    it('with every flag off, no write statement runs', async () => {
        mockFlag.mockResolvedValue(false);
        await outbox('SENT', { createdAt: daysAgo(120), sendAfter: daysAgo(120), sentAt: daysAgo(120) });
        const { proxy, calls } = counting();
        const r = await runPersonalDataRetention({ db: proxy, now: NOW });
        expect(r.dryRun).toBe(true);
        expect(r.emailCopies).toBeGreaterThanOrEqual(1);
        expect(calls).toEqual([]);
    });

    it('a chunk that throws keeps the count of the chunks already deleted', async () => {
        only(RETENTION_FLAGS.emailCopies);
        for (let i = 0; i < 3; i++) await outbox('SENT', { createdAt: daysAgo(120), sendAfter: daysAgo(120), sentAt: daysAgo(120) });
        const { proxy } = counting({ table: 'NotificationOutbox', nth: 3 });
        const r = await runPersonalDataRetention({ db: proxy, now: NOW, chunk: 1 });
        expect(r.failed).toEqual(['emailCopies']);
        expect(r.enforced).toEqual(['emailCopies']);
        expect(r.dryRun).toBe(false);
        expect(r.emailCopies).toBe(2);
    });

    it('keeps an unrevoked expired session an iPhone still receives through', async () => {
        only(RETENTION_FLAGS.sessions);
        const ios = await session({ expiresAt: daysAgo(120) });
        await push('IOS', ios.sessionId);
        const iosRevoked = await session({ revokedAt: daysAgo(120), expiresAt: daysAgo(110) });
        await push('IOS', iosRevoked.sessionId);
        const webOnly = await session({ expiresAt: daysAgo(120) });
        await push('WEB', webOnly.sessionId);
        const unlinked = await session({ expiresAt: daysAgo(120) });
        const yesterday = await session({ expiresAt: daysAgo(1) });

        await runPersonalDataRetention({ db, now: NOW });
        expect(await count('UserSession', ios.id)).toBe(1);
        expect(await count('UserSession', iosRevoked.id)).toBe(0);
        expect(await count('UserSession', webOnly.id)).toBe(0);
        expect(await count('UserSession', unlinked.id)).toBe(0);
        expect(await count('UserSession', yesterday.id)).toBe(1);
    });

    it('removes a browser registration with its session, and no other', async () => {
        const registrations = (sessionId: string) => db.pushSubscription.count({ where: { userSessionId: sessionId } });
        const gone = await session({ expiresAt: daysAgo(120) });
        const paused = await session({ revokedAt: daysAgo(120), expiresAt: daysAgo(110) });
        const recent = await session({ expiresAt: daysAgo(1) });
        for (const s of [gone, paused, recent]) await push('WEB', s.sessionId);
        const phone = await session({ expiresAt: daysAgo(120) });
        await push('IOS', phone.sessionId);

        mockFlag.mockResolvedValue(false);
        await runPersonalDataRetention({ db, now: NOW });
        expect(await registrations(gone.sessionId)).toBe(1);

        only(RETENTION_FLAGS.sessions);
        await runPersonalDataRetention({ db, now: NOW });
        expect(await registrations(gone.sessionId)).toBe(0);
        expect(await registrations(paused.sessionId)).toBe(0);
        expect(await registrations(recent.sessionId)).toBe(1);
        expect(await registrations(phone.sessionId)).toBe(1);
    });

    it('a FAILED mail is aged from its LATER timestamp', async () => {
        only(RETENTION_FLAGS.emailCopies);
        // Created long ago, last attempted ten days ago: LEAST would delete it.
        const recent = await outbox('FAILED', { createdAt: daysAgo(200), sendAfter: daysAgo(10) });
        const old = await outbox('FAILED', { createdAt: daysAgo(200), sendAfter: daysAgo(120) });
        await runPersonalDataRetention({ db, now: NOW });
        expect(await count('NotificationOutbox', recent)).toBe(1);
        expect(await count('NotificationOutbox', old)).toBe(0);
    });

    it('a superseded memory fact is selected by the tombstone kind', async () => {
        only(RETENTION_FLAGS.hiddenFacts);
        const superseded = (await db.assistantMemoryFact.create({
            data: { userId, text: 'old', sourceQuote: 'q', sourceAt: daysAgo(5), supersededAt: daysAgo(3) },
        })).id;
        const live = (await db.assistantMemoryFact.create({
            data: { userId, text: 'live', sourceQuote: 'q', sourceAt: daysAgo(5) },
        })).id;
        await runPersonalDataRetention({ db, now: NOW });
        expect(await count('AssistantMemoryFact', superseded)).toBe(0);
        expect(await count('AssistantMemoryFact', live)).toBe(1);
    });

    it('each flag changes its own kind and no other', async () => {
        const flags = [...new Set(Object.values(RETENTION_FLAGS))];
        expect(flags).toHaveLength(6);
        for (const flag of flags) {
            const s = await session({ revokedAt: daysAgo(120), expiresAt: daysAgo(110) });
            const o = await outbox('SENT', { createdAt: daysAgo(120), sendAfter: daysAgo(120), sentAt: daysAgo(120) });
            const a = await aiUsage(monthsAgo(14));
            const c = (await db.assistantConversation.create({ data: { tenantId, userId, deletedAt: daysAgo(1) } })).id;
            const d = (await db.conversation.create({
                data: { initiatedByUserId: userId, createdAt: monthsAgo(26) },
            })).id;
            const n = (await db.noticeScore.create({
                data: { reportId: key('cr'), score: 1, rationale: 'r', model: 'm', createdAt: daysAgo(120) },
            })).id;
            only(flag);
            const r = await runPersonalDataRetention({ db, now: NOW });
            const changed = {
                sessions: (await count('UserSession', s.id)) === 0,
                emailCopies: (await count('NotificationOutbox', o)) === 0,
                aiUsage: (await db.aiUsageEvent.findUnique({ where: { id: a }, select: { userId: true } }))?.userId === null,
                tombstones: (await count('AssistantConversation', c)) === 0,
                directConversations: (await count('Conversation', d)) === 0,
                noticeScores: (await count('NoticeScore', n)) === 0,
            };
            const expected = {
                sessions: flag === RETENTION_FLAGS.sessions,
                emailCopies: flag === RETENTION_FLAGS.emailCopies,
                aiUsage: flag === RETENTION_FLAGS.aiUsage,
                tombstones: flag === RETENTION_FLAGS.hiddenConversations,
                directConversations: flag === RETENTION_FLAGS.directConversations,
                noticeScores: flag === RETENTION_FLAGS.noticeScores,
            };
            expect([flag, changed]).toEqual([flag, expected]);
            expect([flag, r.failed]).toEqual([flag, []]);
        }
    });
});
