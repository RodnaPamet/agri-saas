/**
 * OD67: a report's trial AI score is deleted 90 days after it was written, and
 * is not written again (#3676).
 *
 * The second half is the one that could go wrong quietly. The scoring queue is
 * "reports with no score row", so without a bound of its own the sweep would
 * put every old report back in it, and each one would be sent to the model
 * again. Both jobs run here, in that order, on the same rows.
 */
const mockFlag = jest.fn<Promise<boolean>, [string, string | null]>();
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    isFeatureEnabled: (key: string, userId: string | null) => mockFlag(key, userId),
}));
const mockScore = jest.fn();
jest.mock('@/app-layer/ai/notice-scorer', () => ({
    scoreNotice: (...a: unknown[]) => mockScore(...a),
    isNoticeScoringConfigured: () => true,
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { runNoticeScore } from '@/app-layer/jobs/notice-score';
import { RETENTION_FLAGS, runPersonalDataRetention } from '@/app-layer/jobs/personal-data-retention';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const SFX = randomUUID().slice(0, 8);
const NOW = new Date();
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
let seq = 0;

async function report(createdAt: Date, scoredAt?: Date): Promise<string> {
    const id = `cr-nsr-${SFX}-${++seq}`;
    await db.$executeRawUnsafe(
        `INSERT INTO "ContentReport"("id","createdAt","subjectKind","subjectId","reasonCode","status")
         VALUES ($1,$2,'LISTING',$3,'MISLEADING_LISTING'::"ReportReasonCode",'REJECTED')`,
        id, createdAt, `listing-${id}`,
    );
    if (scoredAt) {
        await db.noticeScore.create({ data: { reportId: id, score: 5, rationale: 'r', model: 'm', createdAt: scoredAt } });
    }
    return id;
}
const scored = async (reportId: string) => (await db.noticeScore.count({ where: { reportId } })) === 1;
const only = (flag: string) => mockFlag.mockImplementation(async (k) => k === flag);
/** The queue is global: enough for whatever other suites left behind. */
const scoreAll = async () => runNoticeScore({ limit: (await db.contentReport.count()) + 50 });

describeFn('notice scores, 90 days (OD67)', () => {
    beforeEach(() => mockScore.mockResolvedValue({ score: 9, rationale: 'again', model: 'm' }));
    afterEach(() => { mockFlag.mockReset(); mockScore.mockReset(); });
    afterAll(async () => {
        if (DB_AVAILABLE) {
            await db.$executeRawUnsafe(`DELETE FROM "NoticeScore" WHERE "reportId" LIKE $1`, `cr-nsr-${SFX}-%`);
            await db.$executeRawUnsafe(`DELETE FROM "ContentReport" WHERE "id" LIKE $1`, `cr-nsr-${SFX}-%`);
        }
        await db.$disconnect();
    });

    it('a day past goes, a day short stays, and the report itself is not touched', async () => {
        const old = await report(daysAgo(92), daysAgo(91));
        const recent = await report(daysAgo(200), daysAgo(89));

        mockFlag.mockResolvedValue(false);
        const dry = await runPersonalDataRetention({ db, now: NOW });
        expect(dry.noticeScores).toBeGreaterThanOrEqual(1);
        expect([await scored(old), await scored(recent)]).toEqual([true, true]);

        only(RETENTION_FLAGS.noticeScores);
        const r = await runPersonalDataRetention({ db, now: NOW });
        expect(r.enforced).toEqual(['noticeScores']);
        expect(r.noticeScores).toBe(dry.noticeScores);
        expect([await scored(old), await scored(recent)]).toEqual([false, true]);
        expect(await db.contentReport.count({ where: { id: { in: [old, recent] } } })).toBe(2);
    });

    it('a report whose score was deleted is not scored again', async () => {
        const old = await report(daysAgo(92), daysAgo(91));
        // Control: the job does run, and does take a report inside the period.
        const waiting = await report(daysAgo(89));
        only(RETENTION_FLAGS.noticeScores);
        await runPersonalDataRetention({ db, now: NOW });
        expect(await scored(old)).toBe(false);

        only('moderation.notice-score');
        await scoreAll();
        expect([await scored(old), await scored(waiting)]).toEqual([false, true]);
        expect(await db.noticeScore.findFirst({ where: { reportId: waiting }, select: { score: true } }))
            .toEqual({ score: 9 });
    });

    it('a report scored late is still not taken twice', async () => {
        // Filed 170 days ago and scored 91 days ago: only the report's own age
        // counts for the queue, and that is always the greater of the two.
        const late = await report(daysAgo(170), daysAgo(91));
        only(RETENTION_FLAGS.noticeScores);
        await runPersonalDataRetention({ db, now: NOW });
        only('moderation.notice-score');
        await scoreAll();
        expect(await scored(late)).toBe(false);
    });
});
