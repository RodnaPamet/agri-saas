/**
 * The personal-data retention sweep (owner rulings 2026-12-22).
 *
 * Each kind is seeded with rows on BOTH sides of its rule, so a predicate that
 * deleted too much fails as surely as one that deleted too little:
 *
 *   - sessions: revoked 91 days ago (goes), revoked 89 days ago (stays),
 *     expired 91 days ago unrevoked (goes), LIVE but created 400 days ago
 *     (stays — age never makes a live session eligible);
 *   - e-mail copies: SENT 91 days ago (goes), SENT 89 (stays), FAILED with
 *     its last lease 91 days ago (goes), PENDING created 400 days ago (stays);
 *   - AI usage: 13 months old (person cleared, totals kept), 11 months (kept);
 *   - assistant tombstones from before the real delete (go), a live
 *     conversation and fact (stay).
 *
 * The dry run must COUNT them and change nothing; enforcement is the flag.
 */
const mockFlag = jest.fn<Promise<boolean>, [string, string | null]>();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => mockFlag(key, userId),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    RETENTION_FLAGS,
    runPersonalDataRetention,
} from '@/app-layer/jobs/personal-data-retention';
import { encryptField, hashForLookup } from '@/lib/security/encryption';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const SFX = randomUUID().slice(0, 8);
const tenantId = `t-pdr-${SFX}`;
const userId = `u-pdr-${SFX}`;
const NOW = new Date();
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
const monthsAgo = (m: number) => { const x = new Date(NOW); x.setUTCMonth(x.getUTCMonth() - m); return x; };

const ids: Record<string, string> = {};
const GOES = ['sessRevokedOld', 'sessExpiredOld', 'outSentOld', 'outFailedOld', 'convHidden', 'factHidden'];
const STAYS = ['sessRevokedRecent', 'sessLiveAncient', 'outSentRecent', 'outPendingAncient', 'convLive', 'factLive'];
const TABLE: Record<string, string> = {
    sess: 'UserSession', out: 'NotificationOutbox', conv: 'AssistantConversation', fact: 'AssistantMemoryFact',
};
const tableOf = (k: string) => TABLE[Object.keys(TABLE).find((p) => k.startsWith(p))!]!;
const exists = async (k: string) => Number((await db.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n FROM "${tableOf(k)}" WHERE id = $1`, ids[k],
))[0]!.n) === 1;

async function session(key: string, data: { revokedAt?: Date; expiresAt: Date; createdAt?: Date }) {
    ids[key] = (await db.userSession.create({
        data: { sessionId: `${key}-${SFX}`, userId, tenantId, ...data },
    })).id;
}
async function outbox(key: string, status: string, at: { createdAt: Date; sendAfter: Date; sentAt?: Date }) {
    ids[key] = `nob-${key}-${SFX}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "NotificationOutbox"("id","tenantId","type","toEmail","subject","bodyText","dedupeKey","status","createdAt","sendAfter","sentAt")
         VALUES ($1,$2,'TASK_ASSIGNED'::"EmailNotificationType",'x@example.test','s','b',$3,$4::"EmailOutboxStatus",$5,$6,$7)`,
        ids[key], tenantId, `dk-${key}-${SFX}`, status, at.createdAt, at.sendAfter, at.sentAt ?? null,
    );
}
async function aiUsage(key: string, createdAt: Date) {
    ids[key] = (await db.aiUsageEvent.create({
        data: { tenantId, userId, task: 'assistant', model: 'm', backend: 'b', promptTokens: 1,
            completionTokens: 2, totalTokens: 3, costMicros: 1, promptHash: 'h', createdAt },
    })).id;
}

describeFn('personal-data retention sweep', () => {
    beforeAll(async () => {
        await db.$executeRawUnsafe(
            `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,'Farm',$2,NOW())`, tenantId, `pdr-${SFX}`,
        );
        const email = `pdr-${SFX}@example.test`;
        await db.$executeRawUnsafe(
            `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt") VALUES ($1,$2,$3,NOW())`,
            userId, encryptField(email), hashForLookup(email),
        );
        await session('sessRevokedOld', { revokedAt: daysAgo(91), expiresAt: daysAgo(80) });
        await session('sessRevokedRecent', { revokedAt: daysAgo(89), expiresAt: daysAgo(80) });
        await session('sessExpiredOld', { expiresAt: daysAgo(91) });
        await session('sessLiveAncient', { expiresAt: daysAgo(-5), createdAt: daysAgo(400) });

        await outbox('outSentOld', 'SENT', { createdAt: daysAgo(92), sendAfter: daysAgo(92), sentAt: daysAgo(91) });
        await outbox('outSentRecent', 'SENT', { createdAt: daysAgo(92), sendAfter: daysAgo(92), sentAt: daysAgo(89) });
        await outbox('outFailedOld', 'FAILED', { createdAt: daysAgo(95), sendAfter: daysAgo(91) });
        await outbox('outPendingAncient', 'PENDING', { createdAt: daysAgo(400), sendAfter: daysAgo(400) });

        await aiUsage('aiOld', monthsAgo(13));
        await aiUsage('aiRecent', monthsAgo(11));

        ids.convHidden = (await db.assistantConversation.create({ data: { tenantId, userId, deletedAt: daysAgo(1) } })).id;
        ids.convLive = (await db.assistantConversation.create({ data: { tenantId, userId } })).id;
        ids.factHidden = (await db.assistantMemoryFact.create({
            data: { userId, text: 'old point', sourceQuote: 'q', sourceAt: daysAgo(5), deletedAt: daysAgo(1) },
        })).id;
        ids.factLive = (await db.assistantMemoryFact.create({
            data: { userId, text: 'live point', sourceQuote: 'q', sourceAt: daysAgo(5) },
        })).id;
    });

    afterAll(async () => {
        if (DB_AVAILABLE) {
            for (const t of ['UserSession', 'NotificationOutbox', 'AiUsageEvent', 'AssistantConversation']) {
                await db.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, tenantId);
            }
            await db.$executeRawUnsafe(`DELETE FROM "AssistantMemoryFact" WHERE "userId" = $1`, userId);
            await db.$executeRawUnsafe(`DELETE FROM "User" WHERE id = $1`, userId);
            await db.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE id = $1`, tenantId);
        }
        await db.$disconnect();
    });

    it('without the switch it only COUNTS, and changes nothing', async () => {
        mockFlag.mockResolvedValue(false);
        const r = await runPersonalDataRetention({ db, now: NOW });
        expect(r.dryRun).toBe(true);
        for (const key of new Set(Object.values(RETENTION_FLAGS))) {
            expect(mockFlag).toHaveBeenCalledWith(key, null);
        }
        // At least this suite's own eligible rows (the database is shared).
        expect(r.sessions).toBeGreaterThanOrEqual(2);
        expect(r.emailCopies).toBeGreaterThanOrEqual(2);
        expect(r.aiUsage).toBeGreaterThanOrEqual(1);
        expect(r.hiddenConversations).toBeGreaterThanOrEqual(1);
        expect(r.hiddenFacts).toBeGreaterThanOrEqual(1);
        for (const k of [...GOES, ...STAYS]) expect([k, await exists(k)]).toEqual([k, true]);
        const ai = await db.aiUsageEvent.findUnique({ where: { id: ids.aiOld }, select: { userId: true } });
        expect(ai!.userId).toBe(userId);
    });

    it('a payload cannot force enforcement past an OFF switch', async () => {
        mockFlag.mockResolvedValue(false);
        const r = await runPersonalDataRetention({ db, now: NOW, dryRun: false });
        expect(r.dryRun).toBe(true);
        expect(await exists('sessRevokedOld')).toBe(true);
    });

    it('with the switch ON it deletes exactly the eligible rows and unlinks old AI usage', async () => {
        mockFlag.mockResolvedValue(true);
        const r = await runPersonalDataRetention({ db, now: NOW });
        expect(r.dryRun).toBe(false);
        for (const k of GOES) expect([k, await exists(k)]).toEqual([k, false]);
        for (const k of STAYS) expect([k, await exists(k)]).toEqual([k, true]);

        const ai = await db.aiUsageEvent.findMany({
            where: { id: { in: [ids.aiOld!, ids.aiRecent!] } }, select: { id: true, userId: true, totalTokens: true },
        });
        expect(ai.find((a) => a.id === ids.aiOld)).toMatchObject({ userId: null, totalTokens: 3 });
        expect(ai.find((a) => a.id === ids.aiRecent)).toMatchObject({ userId });
    });

    it('each kind has its own switch: sessions ON changes sessions only', async () => {
        mockFlag.mockImplementation(async (key) => key === RETENTION_FLAGS.sessions);
        await session('sessOnlyKind', { revokedAt: daysAgo(100), expiresAt: daysAgo(99) });
        await outbox('outOnlyKind', 'SENT', { createdAt: daysAgo(101), sendAfter: daysAgo(101), sentAt: daysAgo(100) });
        const r = await runPersonalDataRetention({ db, now: NOW });
        expect(r.enforced).toEqual(['sessions']);
        expect(r.dryRun).toBe(false);
        expect(await exists('sessOnlyKind')).toBe(false);
        expect(await exists('outOnlyKind')).toBe(true);
        mockFlag.mockReset();
    });

    it('is bounded: a chunk of 1 and a cap of 1 stops and says so', async () => {
        mockFlag.mockResolvedValue(true);
        await session('sessExtraA', { revokedAt: daysAgo(100), expiresAt: daysAgo(99) });
        await session('sessExtraB', { revokedAt: daysAgo(100), expiresAt: daysAgo(99) });
        const r = await runPersonalDataRetention({ db, now: NOW, chunk: 1, maxChunks: 1 });
        expect(r.sessions).toBe(1);
        expect(r.reachedCap).toContain('sessions');
    });

    it('counts the refresh tokens a session delete cascades to, in the dry run too', async () => {
        await session('sessWithToken', { revokedAt: daysAgo(120), expiresAt: daysAgo(119) });
        await db.nativeRefreshToken.create({
            data: { tokenHash: `th-${SFX}`, userSessionId: ids.sessWithToken!, userId, familyId: `f-${SFX}`, expiresAt: daysAgo(100) },
        });
        mockFlag.mockResolvedValue(false);
        const dry = await runPersonalDataRetention({ db, now: NOW });
        expect(dry.sessionCredentialsCascaded).toBeGreaterThanOrEqual(1);
        expect(await db.nativeRefreshToken.count({ where: { tokenHash: `th-${SFX}` } })).toBe(1);
        mockFlag.mockResolvedValue(true);
        const applied = await runPersonalDataRetention({ db, now: NOW });
        expect(applied.sessionCredentialsCascaded).toBeGreaterThanOrEqual(1);
        expect(await db.nativeRefreshToken.count({ where: { tokenHash: `th-${SFX}` } })).toBe(0);
    });

    it('counts PENDING mail past the retention period and never deletes it', async () => {
        mockFlag.mockResolvedValue(true);
        const r = await runPersonalDataRetention({ db, now: NOW });
        expect(r.pendingEmailsPastRetention).toBeGreaterThanOrEqual(1);
        expect(await exists('outPendingAncient')).toBe(true);
    });

    it('a kind that fails does not stop a later one, and the run says which failed', async () => {
        mockFlag.mockResolvedValue(true);
        await session('sessFailing', { revokedAt: daysAgo(100), expiresAt: daysAgo(99) });
        ids.factFailing = (await db.assistantMemoryFact.create({
            data: { userId, text: 'gone', sourceQuote: 'q', sourceAt: daysAgo(5), deletedAt: daysAgo(1) },
        })).id;
        // `sessions` is the FIRST kind; every statement naming its table throws.
        const sqlOf = (q: unknown) => String((q as { sql?: string })?.sql ?? '');
        const failing = new Proxy(db, {
            get(target, prop, recv) {
                const v = Reflect.get(target, prop, recv);
                if (prop !== '$queryRaw' && prop !== '$executeRaw') return v;
                return (q: unknown, ...rest: unknown[]) => {
                    if (sqlOf(q).includes('"UserSession"')) throw new Error('boom');
                    return (v as (...a: unknown[]) => unknown).call(target, q, ...rest);
                };
            },
        });
        const r = await runPersonalDataRetention({ db: failing, now: NOW });
        expect(r.failed).toEqual(['sessions']);
        expect(r.enforced).toEqual([
            'emailCopies', 'aiUsage', 'hiddenConversations', 'hiddenFacts', 'directConversations', 'noticeScores',
        ]);
        expect(await exists('sessFailing')).toBe(true);
        expect(await exists('factFailing')).toBe(false);
    });
});
