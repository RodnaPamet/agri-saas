/**
 * P5.4a — the moderation console's usecases (#1595).
 *
 * Drives the real usecases against a live database, because the claims worth
 * checking are about what reaches the row and what does NOT reach the caller:
 *
 *   - `moderatorRef` records the KEY GENERATION and nothing a caller supplied;
 *   - the triage queue never returns `reporterUserId`, only whether the notice
 *     was anonymous;
 *   - acting is ONE transaction — a notice is never ACTIONED without an action
 *     row, and an action never exists beside a notice still RECEIVED;
 *   - `NONE` is a decision (→ REJECTED), not a no-op;
 *   - a queued statement has `deliveredAt` NULL and appears in the undelivered
 *     view, which is the drain queue P5.4b will consume.
 *
 * The console runs on the PRIVILEGED client by necessity — every table it
 * touches denies `app_user` — so unlike P5.1's suite there is no RLS arm to
 * exercise here. What this checks instead is that the privileged path writes
 * the right things, which is the only control left once RLS is out of the way.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    listNotices,
    actOnNotice,
    queueStatement,
    listUndeliveredStatements,
    moderatorRefFor,
} from '@/app-layer/usecases/moderation';
import { fileNotice } from '@/app-layer/usecases/trust-safety';
import { decryptField } from '@/lib/security/encryption';
import { encryptField, hashForLookup } from '@/lib/security/encryption';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const REPORTER = `u-p54-reporter-${randomUUID()}`;
const reports: string[] = [];
const actions: string[] = [];
const statements: string[] = [];

const listings: string[] = [];

/**
 * A REAL listing for a notice to name.
 *
 * It was `listing-${randomUUID()}` — an id nothing had — and every test here
 * passed, because nothing looked. #2865 made `CONTENT_REMOVED` actually remove
 * the content, and a removal changing no rows now refuses: recording that
 * outcome against content we never had would deliver an Art 17 statement
 * claiming we removed something that did not exist.
 *
 * No tenant or user row needed — `sellerTenantId` / `sellerUserId` are plain
 * columns with no FK on this table.
 */
async function makeListing(): Promise<string> {
    const id = `el-p54-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "ExchangeListing"
           ("id","sellerTenantId","sellerUserId","side","kind","commodity",
            "quantityTonnes","regionCode","regionName","lat","lon","updatedAt")
         VALUES ($1,$2,$3,'SELL'::"ExchangeSide",'CULTURE'::"ExchangeKind",
                 'wheat',10,'BG-16','Пловдив',42.1,24.7,NOW())`,
        id, `t-p54-${randomUUID()}`, `u-p54-${randomUUID()}`,
    );
    listings.push(id);
    return id;
}

/**
 * A notice naming content that is NOT there.
 *
 * Kept as its own helper because `fileOne` now names a real listing (#2865
 * refuses a removal that changes no rows, so the action tests need a real
 * subject) — and the capture outcome for a missing subject is a property worth
 * keeping: a notice about content that is already gone still has to be
 * answerable, and the reporter must not be able to tell that from success.
 */
async function fileOneAgainstNothing(reporter: string | null = REPORTER) {
    const filed = await fileNotice(
        {
            subjectKind: 'LISTING',
            subjectId: `listing-gone-${randomUUID()}`,
            reasonCode: 'MISLEADING_LISTING',
            detail: 'the grade is not as stated',
        },
        reporter,
    );
    reports.push(filed.id);
    return filed.id;
}

async function fileOne(reporter: string | null = REPORTER) {
    const filed = await fileNotice(
        {
            subjectKind: 'LISTING',
            subjectId: await makeListing(),
            reasonCode: 'MISLEADING_LISTING',
            detail: 'the grade is not as stated',
        },
        reporter,
    );
    reports.push(filed.id);
    return filed.id;
}

const suspendableUsers: string[] = [];

/**
 * A user the suspension path can act on.
 *
 * `updatedAt` is spelled out because `@updatedAt` is applied by the Prisma
 * CLIENT, not as a database default, so a raw INSERT omitting it fails 23502.
 */
async function makeSuspendableUser(): Promise<string> {
    const id = `u-p59-${randomUUID()}`;
    const email = `p59-${randomUUID()}@example.test`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt")
         VALUES ($1,$2,$3,NOW())`,
        id, encryptField(email), hashForLookup(email),
    );
    suspendableUsers.push(id);
    return id;
}

describeFn('P5.4a — the moderation console (#1595)', () => {
    beforeAll(async () => { await globalPrisma.$connect(); });

    afterAll(async () => {
        if (statements.length) {
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "StatementOfReasons" WHERE "id" = ANY($1::text[])`, statements,
            );
        }
        if (listings.length) {
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "ExchangeListing" WHERE "id" = ANY($1::text[])`, listings,
            );
        }
        if (suspendableUsers.length) {
            // Before the actions, which is only cosmetic here (no FK to User —
            // P5.1 ships none on purpose), but keeps the order readable.
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "UserSession" WHERE "userId" = ANY($1::text[])`, suspendableUsers,
            );
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "User" WHERE "id" = ANY($1::text[])`, suspendableUsers,
            );
        }
        if (actions.length) {
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "ModerationAction" WHERE "id" = ANY($1::text[])`, actions,
            );
        }
        if (reports.length) {
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "ReportSnapshot" WHERE "reportId" = ANY($1::text[])`, reports,
            );
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "ContentReport" WHERE "id" = ANY($1::text[])`, reports,
            );
        }
        await globalPrisma.$disconnect();
    });

    describe('the triage queue', () => {
        it('shows a filed notice, with its snapshot outcome', async () => {
            const id = await fileOneAgainstNothing();
            const queue = await listNotices({ status: 'RECEIVED', limit: 200 });
            const mine = queue.find((n) => n.id === id);
            expect(mine).toBeDefined();
            // The snapshot exists and says the subject was not found — this
            // notice names an id nothing has, deliberately. That IS the
            // expected shape: a notice about content that is already gone
            // still has to be answerable, and the reporter cannot tell it from
            // a successful capture.
            expect(mine!.snapshot).not.toBeNull();
            expect(mine!.snapshot!.captureError).toBe('SUBJECT_NOT_FOUND');
        });

        it('CAPTURES a notice whose subject is really there — the control', async () => {
            // The other half, and the reason the test above needed its own
            // helper. Without this, "captureError is SUBJECT_NOT_FOUND" is
            // satisfied by a capture path that never works for anybody.
            const id = await fileOne();
            const queue = await listNotices({ status: 'RECEIVED', limit: 200 });
            const mine = queue.find((n) => n.id === id);
            expect(mine!.snapshot).not.toBeNull();
            expect(mine!.snapshot!.captureError).toBeNull();
        });

        it('NEVER returns reporterUserId — only whether it was anonymous', async () => {
            const mine = await fileOne(REPORTER);
            const anon = await fileOne(null);
            const queue = await listNotices({ limit: 200 });

            const a = queue.find((n) => n.id === mine)!;
            const b = queue.find((n) => n.id === anon)!;
            expect(a.anonymous).toBe(false);
            expect(b.anonymous).toBe(true);

            // The identity is absent from the SHAPE, not merely unused. A
            // moderator decides on the content; knowing who reported it
            // invites deciding on the reporter.
            for (const n of queue) {
                expect(Object.keys(n)).not.toContain('reporterUserId');
            }
            expect(JSON.stringify(queue)).not.toContain(REPORTER);
        });

        it('is oldest-first, because the question is what has waited longest', async () => {
            const queue = await listNotices({ limit: 200 });
            const times = queue.map((n) => n.createdAt.getTime());
            expect([...times].sort((x, y) => x - y)).toEqual(times);
        });
    });

    describe('acting on a notice', () => {
        async function actionsFor(reportId: string): Promise<number> {
            const rows = await globalPrisma.$queryRawUnsafe<Array<{ n: number }>>(
                `SELECT count(*)::int AS n FROM "ModerationAction" WHERE "reportId" = $1`, reportId);
            return rows[0].n;
        }
        async function trackActions(reportId: string): Promise<void> {
            const rows = await globalPrisma.$queryRawUnsafe<Array<{ id: string }>>(
                `SELECT "id" FROM "ModerationAction" WHERE "reportId" = $1`, reportId);
            actions.push(...rows.map((r) => r.id));
        }

        it('refuses to decide a notice twice — 409 NOTICE_ALREADY_DECIDED, nothing written', async () => {
            // A double submit used to record a SECOND action, flip the status
            // and queue a second Art 17 statement about one decision.
            const id = await fileOne();
            await actOnNotice({
                reportId: id, actionKind: 'NONE', rationale: 'looked, nothing wrong',
                actor: { kind: 'platform-key', generation: 'current' },
            });
            await expect(actOnNotice({
                reportId: id, actionKind: 'CONTENT_REMOVED', rationale: 'changed my mind',
                actor: { kind: 'platform-key', generation: 'current' },
            })).rejects.toMatchObject({ code: 'NOTICE_ALREADY_DECIDED', status: 409 });
            await trackActions(id);

            expect(await actionsFor(id)).toBe(1);
            const st = await globalPrisma.$queryRawUnsafe<Array<{ s: string }>>(
                `SELECT "status"::text AS s FROM "ContentReport" WHERE "id" = $1`, id);
            expect(st[0].s).toBe('REJECTED');
        });

        it('two CONCURRENT decisions on one notice record exactly one', async () => {
            // Warm the pool first: on a cold pool the first transaction commits
            // before the second gets a connection, and the race never happens.
            const { prisma: appPrisma } = await import('@/lib/prisma');
            await Promise.all(Array.from({ length: 4 }, () => appPrisma.$queryRawUnsafe('SELECT 1')));

            const id = await fileOne();
            const results = await Promise.allSettled([0, 1].map(() => actOnNotice({
                reportId: id, actionKind: 'NONE', rationale: 'looked',
                actor: { kind: 'platform-key', generation: 'current' },
            })));
            await trackActions(id);

            expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
            const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
            expect(refused).toHaveLength(1);
            expect(refused[0].reason).toMatchObject({ code: 'NOTICE_ALREADY_DECIDED' });
            expect(await actionsFor(id)).toBe(1);
        });

        it('records the KEY GENERATION as the moderator, not anything supplied', async () => {
            const id = await fileOne();
            const { actionId } = await actOnNotice({
                reportId: id,
                actionKind: 'CONTENT_REMOVED',
                rationale: 'grade claim unsubstantiated',
                actor: { kind: 'platform-key', generation: 'current' },
            });
            actions.push(actionId);

            const row = await globalPrisma.$queryRawUnsafe<Array<{ r: string }>>(
                `SELECT "moderatorRef" AS r FROM "ModerationAction" WHERE "id" = $1`, actionId,
            );
            expect(row[0].r).toBe(moderatorRefFor({ kind: 'platform-key', generation: 'current' }));
            expect(row[0].r).toBe('platform-key:current');
            // Prefixed, so a reader cannot mistake it for a person's handle.
            expect(row[0].r).toMatch(/^platform-key:/);
        });

        it('distinguishes the two generations, which is the whole point of recording it', async () => {
            // A bare constant would make every action look identical; the
            // generation narrows a compromise window to one side of a rotation.
            const id = await fileOne();
            const { actionId } = await actOnNotice({
                // CONTENT_REMOVED, the only content outcome this platform can
                // perform. `CONTENT_DEMOTED` was deleted outright by #2868:
                // there is no ranking to demote within, so a recorded
                // demotion announced a sanction that does not exist.
                reportId: id, actionKind: 'CONTENT_REMOVED',
                rationale: 'demoted pending evidence', actor: { kind: 'platform-key', generation: 'previous' },
            });
            actions.push(actionId);
            const row = await globalPrisma.$queryRawUnsafe<Array<{ r: string }>>(
                `SELECT "moderatorRef" AS r FROM "ModerationAction" WHERE "id" = $1`, actionId,
            );
            expect(row[0].r).toBe('platform-key:previous');
            expect(row[0].r).not.toBe('platform-key:current');
        });

        it('moves the notice and writes the action TOGETHER', async () => {
            const id = await fileOne();
            // P5.9: an access-withholding outcome now REQUIRES the account to
            // withhold from. This test used to pass `ACCOUNT_SUSPENDED` with no
            // target, which is #1635 exactly — the console accepted it, the
            // statement told the person they were suspended, and nothing was.
            const target = await makeSuspendableUser();
            const { actionId, status, suspended } = await actOnNotice({
                reportId: id, actionKind: 'ACCOUNT_SUSPENDED',
                rationale: 'repeat offender', actor: { kind: 'platform-key', generation: 'current' },
                suspendUserId: target,
            });
            actions.push(actionId);
            expect(status).toBe('ACTIONED');

            // Both halves, read back on the privileged path. Either alone is a
            // state the queue cannot tell from a crash.
            const rows = await globalPrisma.$queryRawUnsafe<Array<{ s: string; n: bigint }>>(
                `SELECT r."status" AS s, COUNT(a."id")::bigint AS n
                 FROM "ContentReport" r
                 LEFT JOIN "ModerationAction" a ON a."reportId" = r."id"
                 WHERE r."id" = $1 GROUP BY r."status"`, id,
            );
            expect(rows[0].s).toBe('ACTIONED');
            expect(Number(rows[0].n)).toBe(1);

            // THE THIRD HALF, which is what P5.9 adds: the account is actually
            // suspended. The decision and the act are one transaction, so a
            // recorded suspension that did not happen is unreachable.
            expect(suspended).toBe(true);
            const u = await globalPrisma.$queryRawUnsafe<Array<{ s: Date | null }>>(
                `SELECT "suspendedAt" AS s FROM "User" WHERE "id" = $1`, target);
            expect(u[0].s).not.toBeNull();
        });

        it('REFUSES to record a suspension with no account named', async () => {
            // The property that closes #1635: the outcome cannot be recorded
            // without being performed. Supplied rather than derived because a
            // notice names CONTENT — a reported listing belongs to a farm.
            const id = await fileOne();
            await expect(actOnNotice({
                reportId: id, actionKind: 'ACCOUNT_SUSPENDED',
                rationale: 'no target given', actor: { kind: 'platform-key', generation: 'current' },
            // On the CODE, not the message. `toThrow(string)` matches the
            // MESSAGE, and this passed only because the throw site passed its
            // own code as the message — which is what showed a farmer
            // «SUSPEND_TARGET_REQUIRED» until #1677 gave it a sentence. The
            // code is the contract; the message is displayed copy and is now
            // localised, so asserting on it couples this test to wording.
            })).rejects.toMatchObject({ code: 'SUSPEND_TARGET_REQUIRED' });

            // And NOTHING was recorded — the refusal is inside the transaction,
            // so the action row and the status move roll back together.
            const rows = await globalPrisma.$queryRawUnsafe<Array<{ s: string; n: bigint }>>(
                `SELECT r."status" AS s, COUNT(a."id")::bigint AS n
                 FROM "ContentReport" r
                 LEFT JOIN "ModerationAction" a ON a."reportId" = r."id"
                 WHERE r."id" = $1 GROUP BY r."status"`, id,
            );
            expect(rows[0].s).toBe('RECEIVED');
            expect(Number(rows[0].n)).toBe(0);
        });

        it('P11.9 — REFUSES to record a suspension of an account that does not exist', async () => {
            // `suspendAccountOnTx` answers `applied: false` for a missing user
            // rather than throwing, and the decision used to commit anyway:
            // ACTIONED, an action row, a statement queued to nobody, and
            // nobody suspended. The refusal must roll ALL of it back.
            const id = await fileOne();
            const ghost = `u-ghost-${randomUUID()}`;
            await expect(actOnNotice({
                reportId: id, actionKind: 'ACCOUNT_SUSPENDED', suspendUserId: ghost,
                rationale: 'target does not exist', actor: { kind: 'platform-key', generation: 'current' },
            })).rejects.toMatchObject({ code: 'SUSPEND_TARGET_NOT_FOUND' });

            const rows = await globalPrisma.$queryRawUnsafe<Array<{ s: string; n: bigint }>>(
                `SELECT r."status" AS s, COUNT(a."id")::bigint AS n
                 FROM "ContentReport" r
                 LEFT JOIN "ModerationAction" a ON a."reportId" = r."id"
                 WHERE r."id" = $1 GROUP BY r."status"`, id,
            );
            expect(rows[0].s).toBe('RECEIVED');
            expect(Number(rows[0].n)).toBe(0);
            const statements = await globalPrisma.$queryRawUnsafe<Array<{ n: bigint }>>(
                `SELECT COUNT(*)::bigint AS n FROM "StatementOfReasons" WHERE "recipientUserId" = $1`, ghost,
            );
            expect(Number(statements[0].n)).toBe(0);
        });

        it('treats NONE as a DECISION — rejected, not left received', async () => {
            const id = await fileOne();
            const { actionId, status } = await actOnNotice({
                reportId: id, actionKind: 'NONE',
                rationale: 'looked; the listing is accurate', actor: { kind: 'platform-key', generation: 'current' },
            });
            actions.push(actionId);
            // "Looked and did nothing" must be distinguishable from "never
            // looked", which an absent row cannot express.
            expect(status).toBe('REJECTED');
            const rows = await globalPrisma.$queryRawUnsafe<Array<{ k: string }>>(
                `SELECT "actionKind"::text AS k FROM "ModerationAction" WHERE "id" = $1`, actionId,
            );
            expect(rows[0].k).toBe('NONE');
        });

        it('sanitises the rationale, which becomes the Art 17 text', async () => {
            const id = await fileOne();
            const { actionId } = await actOnNotice({
                reportId: id, actionKind: 'CONTENT_REMOVED',
                rationale: '<script>alert(1)</script>unsubstantiated', actor: { kind: 'platform-key', generation: 'current' },
            });
            actions.push(actionId);
            const raw = await globalPrisma.$queryRawUnsafe<Array<{ r: string }>>(
                `SELECT "rationale" AS r FROM "ModerationAction" WHERE "id" = $1`, actionId,
            );

            // ENCRYPTED AT REST, asserted first — and this is why the test
            // decrypts explicitly rather than reading through `globalPrisma`'s
            // models. That client is a bare `PrismaClient` with only the pg
            // adapter: it carries none of the app's extensions, so it neither
            // encrypts on write nor decrypts on read. Reading the model
            // returned `v1:…` exactly as the raw query does, which is how
            // this assertion failed twice.
            expect(raw[0].r).toMatch(/^v\d+:/);
            expect(raw[0].r).not.toContain('unsubstantiated');

            // And the plaintext underneath is sanitised. Both halves matter:
            // an envelope alone would pass on text that was never cleaned, and
            // clean text alone would pass on a column stored in the open.
            const plain = decryptField(raw[0].r);
            expect(plain).not.toContain('<script');
            expect(plain).toContain('unsubstantiated');
        });

        it('reports a missing notice rather than inventing an action', async () => {
            const result = await actOnNotice({
                reportId: `cr-nope-${randomUUID()}`, actionKind: 'NONE',
                rationale: 'x', actor: { kind: 'platform-key', generation: 'current' },
            });
            expect(result.actionId).toBe('');
        });
    });

    describe('statements of reasons', () => {
        it('queues with deliveredAt NULL — the row IS the outbox', async () => {
            const id = await fileOne();
            const { actionId } = await actOnNotice({
                reportId: id, actionKind: 'CONTENT_REMOVED',
                rationale: 'removed', actor: { kind: 'platform-key', generation: 'current' },
            });
            actions.push(actionId);

            const { statementId } = await queueStatement({
                actionId,
                // A REAL account since #2574: `queueStatement` now refuses a
                // recipient that does not exist, because such a statement could
                // never be delivered.
                recipientUserId: await makeSuspendableUser(),
                locale: 'bg',
                bodyRendered: 'Вашата обява беше премахната.',
                actor: { kind: 'platform-key', generation: 'current' },
            });
            statements.push(statementId);

            const rows = await globalPrisma.$queryRawUnsafe<Array<{ d: Date | null }>>(
                `SELECT "deliveredAt" AS d FROM "StatementOfReasons" WHERE "id" = $1`, statementId,
            );
            expect(rows[0].d).toBeNull();
        });

        it('#2574 — refuses an action id that names no decision, writing nothing', async () => {
            const recipient = await makeSuspendableUser();
            const bogus = `ma-p54-none-${randomUUID()}`;
            await expect(queueStatement({
                actionId: bogus,
                recipientUserId: recipient,
                locale: 'bg',
                bodyRendered: 'x',
                actor: { kind: 'platform-key', generation: 'current' },
            })).rejects.toMatchObject({ code: 'STATEMENT_ACTION_NOT_FOUND', status: 400 });
            const rows = await globalPrisma.$queryRawUnsafe<Array<{ n: number }>>(
                `SELECT count(*)::int AS n FROM "StatementOfReasons" WHERE "actionId" = $1`, bogus);
            expect(rows[0].n).toBe(0);
        });

        it('#2574 — refuses a recipient that names no account, writing nothing', async () => {
            const id = await fileOne();
            const { actionId } = await actOnNotice({
                reportId: id, actionKind: 'CONTENT_REMOVED',
                rationale: 'removed', actor: { kind: 'platform-key', generation: 'current' },
            });
            actions.push(actionId);
            // `actOnNotice` auto-queues for the LISTING's seller, who has no
            // account here — so count only rows for the bogus recipient.
            const bogus = `u-p54-none-${randomUUID()}`;
            await expect(queueStatement({
                actionId,
                recipientUserId: bogus,
                locale: 'bg',
                bodyRendered: 'x',
                actor: { kind: 'platform-key', generation: 'current' },
            })).rejects.toMatchObject({ code: 'STATEMENT_RECIPIENT_NOT_FOUND', status: 400 });
            const rows = await globalPrisma.$queryRawUnsafe<Array<{ n: number }>>(
                `SELECT count(*)::int AS n FROM "StatementOfReasons" WHERE "recipientUserId" = $1`, bogus);
            expect(rows[0].n).toBe(0);
        });

        it('appears in the undelivered view, which is the compliance surface', async () => {
            const undelivered = await listUndeliveredStatements(200);
            expect(undelivered.length).toBeGreaterThan(0);
            expect(undelivered.map((s) => s.id)).toEqual(
                expect.arrayContaining([statements[statements.length - 1]]),
            );
            // `bodyRendered` is NOT in the view: it is the delivered text,
            // encrypted at rest, and this surface needs to know THAT something
            // is stuck rather than to re-read what it says.
            for (const s of undelivered) {
                expect(Object.keys(s)).not.toContain('bodyRendered');
            }
        });

        it('is oldest-first, because the LAG is what is being measured', async () => {
            const undelivered = await listUndeliveredStatements(200);
            const times = undelivered.map((s) => s.createdAt.getTime());
            expect([...times].sort((x, y) => x - y)).toEqual(times);
        });
    });
});
