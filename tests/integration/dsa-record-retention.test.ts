/**
 * DSA trust & safety retention (#3676) against real Postgres: which CASES go,
 * which stay, and that a failure part-way leaves every case whole.
 *
 * The sweep is platform-wide, so every row here is dated around 2021 and the
 * sweep runs at a fixed `NOW` whose cutoff is 2021-01-01T00:00:00.000Z. Rows
 * other suites write (dated today) are years inside that window and cannot be
 * selected — the isolation is the dates, not a filter in the sweep.
 *
 * Every "kept" assertion is paired with a "deleted" one in the same run,
 * because a sweep that deleted nothing would satisfy every kept assertion.
 */
import { randomUUID } from 'crypto';

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

import { dsaRetentionCutoff, runDsaRecordRetention } from '@/app-layer/jobs/dsa-record-retention';
import { getStorageProvider } from '@/lib/storage';
import { appendPlatformAuditEntry, verifyPlatformChain } from '@/lib/audit/platform-audit-writer';

import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const NOW = new Date('2027-01-01T00:00:00.000Z');
const CUTOFF = dsaRetentionCutoff(NOW); // 2021-01-01T00:00:00.000Z
const OLD = new Date(CUTOFF.getTime() - 1); // 1 ms past the window
const EDGE = new Date(CUTOFF.getTime()); // exactly at it: still inside
const YOUNG = new Date(CUTOFF.getTime() + 1); // 1 ms inside
const VERY_OLD = new Date('2020-01-01T00:00:00.000Z');

const SFX = randomUUID().slice(0, 8);
const id = (p: string) => `dsa-ret-${p}-${SFX}-${randomUUID().slice(0, 6)}`;
const made = { reports: [] as string[], actions: [] as string[], statements: [] as string[], listings: [] as string[], users: [] as string[] };

async function report(createdAt: Date, status = 'ACTIONED', subjectId = id('subject')): Promise<string> {
    const rid = id('r');
    await db.$executeRawUnsafe(
        `INSERT INTO "ContentReport"("id","createdAt","subjectKind","subjectId","reasonCode","status")
         VALUES ($1,$2,'LISTING'::"ReportSubjectKind",$3,'SPAM'::"ReportReasonCode",$4::"ReportStatus")`,
        rid, createdAt, subjectId, status,
    );
    await db.$executeRawUnsafe(
        `INSERT INTO "ReportSnapshot"("id","capturedAt","reportId","subjectKind","subjectId","body")
         VALUES ($1,$2,$3,'LISTING'::"ReportSubjectKind",$4,'')`,
        id('sn'), createdAt, rid, subjectId,
    );
    made.reports.push(rid);
    return rid;
}

async function action(
    createdAt: Date,
    reportId: string | null,
    kind = 'NONE',
    subjectKind = 'LISTING',
    subjectId = id('subject'),
): Promise<string> {
    const aid = id('a');
    await db.$executeRawUnsafe(
        `INSERT INTO "ModerationAction"("id","createdAt","reportId","moderatorRef","actionKind","subjectKind","subjectId","rationale")
         VALUES ($1,$2,$3,'test',$4::"ModerationActionKind",$5::"ReportSubjectKind",$6,'')`,
        aid, createdAt, reportId, kind, subjectKind, subjectId,
    );
    made.actions.push(aid);
    return aid;
}

async function statement(createdAt: Date, actionId: string, delivered = true, recipient = 'nobody'): Promise<string> {
    const sid = id('st');
    await db.$executeRawUnsafe(
        `INSERT INTO "StatementOfReasons"("id","createdAt","actionId","recipientUserId","locale","bodyRendered","deliveredAt")
         VALUES ($1,$2,$3,$4,'bg','',$5)`,
        sid, createdAt, actionId, recipient, delivered ? createdAt : null,
    );
    made.statements.push(sid);
    return sid;
}

async function user(suspended: boolean): Promise<string> {
    const uid = id('u');
    await db.$executeRawUnsafe(
        `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt","suspendedAt") VALUES ($1,$2,$3,NOW(),$4)`,
        uid, `enc-${uid}`, `hash-${uid}`, suspended ? VERY_OLD : null,
    );
    made.users.push(uid);
    return uid;
}

const exists = async (table: string, rowId: string) =>
    (await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}" WHERE id = $1`, rowId))[0]!.n > 0n;

afterAll(async () => {
    if (DB_AVAILABLE) {
        await db.$executeRawUnsafe(`DELETE FROM "StatementOfReasons" WHERE id = ANY($1)`, made.statements);
        await db.$executeRawUnsafe(`DELETE FROM "ModerationAction" WHERE id = ANY($1)`, made.actions);
        await db.$executeRawUnsafe(`DELETE FROM "ReportSnapshot" WHERE "reportId" = ANY($1)`, made.reports);
        await db.$executeRawUnsafe(`DELETE FROM "ContentReport" WHERE id = ANY($1)`, made.reports);
        await db.$executeRawUnsafe(`DELETE FROM "ExchangeListing" WHERE id = ANY($1)`, made.listings);
        await db.$executeRawUnsafe(`DELETE FROM "User" WHERE id = ANY($1)`, made.users);
    }
    await db.$disconnect();
});

describeFn('dsa-record-retention (real Postgres)', () => {
    it('the boundary: 1 ms past goes, exactly at and 1 ms inside stay — for each table', async () => {
        // Report past, its action and statement past → whole case goes.
        const rOld = await report(OLD);
        const aOld = await action(OLD, rOld);
        const sOld = await statement(OLD, aOld);
        // Report exactly at the cutoff → stays, with everything on it.
        const rEdge = await report(EDGE);
        const aEdge = await action(OLD, rEdge);
        // Report past, but its ACTION 1 ms inside → stays.
        const rActYoung = await report(OLD);
        await action(YOUNG, rActYoung);
        // Report and action past, STATEMENT 1 ms inside → stays.
        const rStYoung = await report(OLD);
        const aStYoung = await action(OLD, rStYoung);
        const sYoung = await statement(YOUNG, aStYoung);

        await runDsaRecordRetention({ now: NOW, db: db as never });

        expect(await exists('ContentReport', rOld)).toBe(false);
        expect(await exists('ModerationAction', aOld)).toBe(false);
        expect(await exists('StatementOfReasons', sOld)).toBe(false);
        expect(await exists('ContentReport', rEdge)).toBe(true);
        expect(await exists('ModerationAction', aEdge)).toBe(true);
        expect(await exists('ContentReport', rActYoung)).toBe(true);
        expect(await exists('ContentReport', rStYoung)).toBe(true);
        expect(await exists('ModerationAction', aStYoung)).toBe(true);
        expect(await exists('StatementOfReasons', sYoung)).toBe(true);
    });

    it('removed then restored: the case stays while the restoration is young, and goes whole once it is old', async () => {
        const subject = id('post');
        const rYoungRestore = await report(VERY_OLD, 'ACTIONED', subject);
        const removal = await action(VERY_OLD, rYoungRestore, 'CONTENT_REMOVED', 'LISTING', subject);
        const removalSt = await statement(VERY_OLD, removal);
        const restore = await action(YOUNG, rYoungRestore, 'CONTENT_RESTORED', 'LISTING', subject);

        const rOldRestore = await report(VERY_OLD);
        const removal2 = await action(VERY_OLD, rOldRestore, 'CONTENT_REMOVED');
        const restore2 = await action(OLD, rOldRestore, 'CONTENT_RESTORED');

        await runDsaRecordRetention({ now: NOW, db: db as never });

        // Not a single row of the first case may go: before, the removal and
        // its statement were deleted while the restoration and notice stayed.
        expect(await exists('ContentReport', rYoungRestore)).toBe(true);
        expect(await exists('ModerationAction', removal)).toBe(true);
        expect(await exists('StatementOfReasons', removalSt)).toBe(true);
        expect(await exists('ModerationAction', restore)).toBe(true);
        expect(await exists('ContentReport', rOldRestore)).toBe(false);
        expect(await exists('ModerationAction', removal2)).toBe(false);
        expect(await exists('ModerationAction', restore2)).toBe(false);
    });

    it('several statements on one action: one young statement holds the whole case', async () => {
        const r = await report(VERY_OLD);
        const a = await action(VERY_OLD, r);
        const s1 = await statement(VERY_OLD, a);
        const s2 = await statement(OLD, a);
        const s3 = await statement(YOUNG, a);
        // Many statements on one action, which the old capped read missed.
        for (let i = 0; i < 12; i++) await statement(VERY_OLD, a);

        await runDsaRecordRetention({ now: NOW, db: db as never });

        for (const s of [s1, s2, s3]) expect(await exists('StatementOfReasons', s)).toBe(true);
        expect(await exists('ContentReport', r)).toBe(true);
    });

    it('holds undecided, undelivered and in-force cases, and counts them', async () => {
        const undecided = await report(VERY_OLD, 'RECEIVED');
        const rUndelivered = await report(VERY_OLD);
        const aUndelivered = await action(VERY_OLD, rUndelivered);
        await statement(VERY_OLD, aUndelivered, false);
        // A removal whose listing is still hidden.
        const listingId = id('el');
        await db.$executeRawUnsafe(
            `INSERT INTO "ExchangeListing"
               ("id","sellerTenantId","sellerUserId","side","kind","commodity",
                "quantityTonnes","regionCode","regionName","lat","lon","updatedAt","removedByModerationAt")
             VALUES ($1,$2,'nobody','SELL'::"ExchangeSide",'CULTURE'::"ExchangeKind",
                     'wheat',10,'BG-16','Пловдив',42.1,24.7,NOW(),NOW())`,
            listingId, id('t'),
        );
        made.listings.push(listingId);
        const rInForce = await report(VERY_OLD);
        await action(VERY_OLD, rInForce, 'CONTENT_REMOVED', 'LISTING', listingId);
        const control = await report(VERY_OLD);

        const r = await runDsaRecordRetention({ now: NOW, db: db as never });

        expect(await exists('ContentReport', undecided)).toBe(true);
        expect(await exists('ContentReport', rUndelivered)).toBe(true);
        expect(await exists('ContentReport', control)).toBe(false);
        expect(r.held.undecided).toBeGreaterThanOrEqual(1);
        expect(r.held.undelivered).toBeGreaterThanOrEqual(1);
        expect(await exists('ContentReport', rInForce)).toBe(true);
        expect(r.held.inForce).toBeGreaterThanOrEqual(1);
    });

    it('an account action is in force while that account is still suspended, and goes once it is lifted', async () => {
        const stillSuspended = await user(true);
        const lifted = await user(false);

        // Proactive (no notice): the subject IS the person. With no statement,
        // the subject is what decides, not the missing recipient.
        const proSuspended = await action(VERY_OLD, null, 'ACCOUNT_SUSPENDED', 'ACCOUNT', stillSuspended);
        const proLifted = await action(VERY_OLD, null, 'ACCOUNT_SUSPENDED', 'ACCOUNT', lifted);
        const proLiftedWithStatement = await action(VERY_OLD, null, 'ACCOUNT_SUSPENDED', 'ACCOUNT', lifted);
        const proLiftedSt = await statement(VERY_OLD, proLiftedWithStatement, true, lifted);

        // On a notice: the subject is the CONTENT, and the person is only the
        // statement's recipient.
        const rSuspended = await report(VERY_OLD);
        const rSuspendedAct = await action(VERY_OLD, rSuspended, 'ACCOUNT_TERMINATED', 'LISTING');
        await statement(VERY_OLD, rSuspendedAct, true, stillSuspended);
        const rLifted = await report(VERY_OLD);
        const rLiftedAct = await action(VERY_OLD, rLifted, 'ACCOUNT_SUSPENDED', 'LISTING');
        await statement(VERY_OLD, rLiftedAct, true, lifted);
        // No statement and a content subject: nobody can be shown to be
        // unsuspended, so it is kept.
        const rNoStatement = await report(VERY_OLD);
        await action(VERY_OLD, rNoStatement, 'ACCOUNT_SUSPENDED', 'LISTING');

        const r = await runDsaRecordRetention({ now: NOW, db: db as never });

        expect(await exists('ModerationAction', proSuspended)).toBe(true);
        expect(await exists('ModerationAction', proLifted)).toBe(false);
        expect(await exists('ModerationAction', proLiftedWithStatement)).toBe(false);
        expect(await exists('StatementOfReasons', proLiftedSt)).toBe(false);
        expect(await exists('ContentReport', rSuspended)).toBe(true);
        expect(await exists('ContentReport', rLifted)).toBe(false);
        expect(await exists('ContentReport', rNoStatement)).toBe(true);
        expect(r.held.inForce).toBeGreaterThanOrEqual(3);
    });

    it('a dry run reports what a real run then deletes, and deletes nothing', async () => {
        const r = await report(VERY_OLD);
        const a = await action(VERY_OLD, r);
        await statement(VERY_OLD, a);
        const lone = await action(VERY_OLD, null, 'CONTENT_AUTO_HIDDEN', 'CHANNEL_POST', id('gone-post'));
        await statement(VERY_OLD, lone);

        const dry = await runDsaRecordRetention({ now: NOW, db: db as never, dryRun: true });
        expect(await exists('ContentReport', r)).toBe(true);
        expect(await exists('ModerationAction', lone)).toBe(true);

        const real = await runDsaRecordRetention({ now: NOW, db: db as never });
        expect(await exists('ContentReport', r)).toBe(false);
        expect(await exists('ModerationAction', lone)).toBe(false);
        const { dryRun: _d, ...dryCounts } = dry;
        const { dryRun: _r, ...realCounts } = real;
        expect(realCounts).toEqual(dryCounts);
    });

    it('a failure part-way through deletes nothing, then the next run completes', async () => {
        const r = await report(VERY_OLD);
        const a = await action(VERY_OLD, r);
        const s = await statement(VERY_OLD, a);
        const fn = `dsa_ret_fail_${SFX.replace(/-/g, '')}`;
        // Fails the REPORT delete, which runs after the statement and action
        // deletes in the same statement.
        await db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF OLD.id = '${r}' THEN RAISE EXCEPTION 'forced failure'; END IF; RETURN OLD; END $$`);
        await db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE DELETE ON "ContentReport" FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
        try {
            await expect(runDsaRecordRetention({ now: NOW, db: db as never })).rejects.toThrow(/forced failure/);
            expect(await exists('StatementOfReasons', s)).toBe(true);
            expect(await exists('ModerationAction', a)).toBe(true);
            expect(await exists('ContentReport', r)).toBe(true);
        } finally {
            await db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON "ContentReport"`);
            await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
        }
        await runDsaRecordRetention({ now: NOW, db: db as never });
        expect(await exists('ContentReport', r)).toBe(false);
        expect(await exists('StatementOfReasons', s)).toBe(false);
    });

    describe('the saved photo or voice note (#3758)', () => {
        const stored = (key: string) => getStorageProvider().head(key).then(() => true, () => false);
        const newFile = async () => {
            const key = `dsa-evidence/${id('file')}.jpg`;
            await getStorageProvider().write(key, Buffer.from('synthetic'));
            return key;
        };
        const attach = (reportId: string, key: string) =>
            db.reportSnapshot.updateMany({ where: { reportId }, data: { mediaKey: key, mediaMime: 'image/jpeg' } });
        afterEach(() => jest.restoreAllMocks());

        it('goes with its case, and stays with a case that is held or young', async () => {
            const [gone, held, young] = [await report(VERY_OLD), await report(VERY_OLD, 'RECEIVED'), await report(YOUNG)];
            const keys = [await newFile(), await newFile(), await newFile()];
            for (const [i, r] of [gone, held, young].entries()) await attach(r, keys[i]!);

            const dry = await runDsaRecordRetention({ now: NOW, db: db as never, dryRun: true });
            expect(dry.media).toBe(1);
            expect(await stored(keys[0]!)).toBe(true);

            const r = await runDsaRecordRetention({ now: NOW, db: db as never });
            expect(r.media).toBe(1);
            expect(await exists('ContentReport', gone)).toBe(false);
            expect(await Promise.all(keys.map(stored))).toEqual([false, true, true]);
            expect(await exists('ContentReport', held)).toBe(true);
            await Promise.all(keys.map((k) => getStorageProvider().delete(k)));
        });

        it('a copy two notices share stays until the last of them goes', async () => {
            const key = await newFile();
            const [first, last] = [await report(VERY_OLD), await report(VERY_OLD, 'RECEIVED')];
            await attach(first, key);
            await attach(last, key);

            await runDsaRecordRetention({ now: NOW, db: db as never });
            expect(await exists('ContentReport', first)).toBe(false);
            expect(await stored(key)).toBe(true);

            await db.contentReport.update({ where: { id: last }, data: { status: 'REJECTED' } });
            await runDsaRecordRetention({ now: NOW, db: db as never });
            expect(await exists('ContentReport', last)).toBe(false);
            expect(await stored(key)).toBe(false);
        });

        it('a file that cannot be deleted keeps its whole case, and only that one, for the next run', async () => {
            const [stuck, other] = [await report(VERY_OLD), await report(VERY_OLD)];
            const [stuckKey, otherKey] = [await newFile(), await newFile()];
            await attach(stuck, stuckKey);
            await attach(other, otherKey);
            const storage = getStorageProvider();
            const real = storage.delete.bind(storage);
            const spy = jest.spyOn(storage, 'delete').mockImplementation((key) =>
                key === stuckKey ? Promise.reject(new Error('disk said no')) : real(key));

            const r = await runDsaRecordRetention({ now: NOW, db: db as never });
            expect(r.held.mediaNotDeleted).toBe(1);
            expect(await exists('ContentReport', stuck)).toBe(true);
            expect((await db.reportSnapshot.findFirstOrThrow({ where: { reportId: stuck } })).mediaKey).toBe(stuckKey);
            expect(await exists('ContentReport', other)).toBe(false);
            expect(await stored(otherKey)).toBe(false);

            spy.mockRestore();
            const next = await runDsaRecordRetention({ now: NOW, db: db as never });
            expect(next.held.mediaNotDeleted).toBe(0);
            expect(await exists('ContentReport', stuck)).toBe(false);
            expect(await stored(stuckKey)).toBe(false);
        });
    });

    it('leaves the platform moderation chain verifiable', async () => {
        await appendPlatformAuditEntry(
            { scope: 'moderation', action: 'MODERATION_ACTION_RECORDED', detailsJson: { test: SFX } },
            db as never,
        );
        const r = await report(VERY_OLD);
        await action(VERY_OLD, r);
        await runDsaRecordRetention({ now: NOW, db: db as never });
        expect(await exists('ContentReport', r)).toBe(false);
        const verdict = await verifyPlatformChain('moderation', db as never);
        expect(verdict.entries).toBeGreaterThan(0);
        expect(verdict.intact).toBe(true);
    });
});
