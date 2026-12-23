/**
 * A signed-in reporter is told what became of their notice (#3848).
 *
 * The claims: every decision reaches them, including «no action»; the letter
 * never names the measure; it is in THEIR language; and nothing reads as
 * delivered unless a send resolved. The mailer is a double — which text
 * reaches which address is what is under test.
 *
 * Rows are BACKDATED so this suite's notices are ahead of any others another
 * suite left undelivered in a reused database, and every assertion is scoped to
 * its own ids.
 */
const send = jest.fn();
jest.mock('@/lib/mailer', () => ({
    sendEmail: jest.fn(),
    sendEmailOrFail: (...a: unknown[]) => send(...a),
    getEmailProvider: jest.fn(),
}));

import { randomUUID } from 'crypto';

import {
    NOTICE_OUTCOME_MAX_ATTEMPTS,
    runNoticeOutcomeDispatch,
} from '@/app-layer/jobs/notice-outcome-dispatch';
import { actOnNotice } from '@/app-layer/usecases/moderation';
import { prisma } from '@/lib/prisma';

import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = randomUUID().slice(0, 8);
const users: string[] = [];
const reports: string[] = [];
let seeded = 0;

async function reporter(over: { uiLanguage?: string; pseudonymisedAt?: Date } = {}) {
    const id = `u-noc-${TAG}-${users.length}`;
    const email = `noc-${TAG}-${users.length}@example.test`;
    await prisma.user.create({ data: { id, email, name: 'R', ...over } });
    users.push(id);
    return { id, email };
}

async function notice(reporterUserId: string | null, status: 'RECEIVED' | 'ACTIONED' | 'REJECTED') {
    const id = `cr-noc-${TAG}-${seeded}`;
    await prisma.contentReport.create({
        data: {
            id, reporterUserId, status,
            createdAt: new Date(Date.UTC(2000, 0, 1, 0, 0, seeded++)),
            subjectKind: 'LISTING', subjectId: `l-${randomUUID()}`,
            reasonCode: 'SCAM_OR_FRAUD', detail: 'моите думи',
        },
    });
    reports.push(id);
    return id;
}

type Mail = { to: string; subject: string; text: string; purpose: string; subjectIds: string[] };
const mailFor = (id: string) =>
    send.mock.calls.map((c) => c[0] as Mail).find((m) => m.subjectIds.includes(id));
const row = (id: string) => prisma.contentReport.findUniqueOrThrow({ where: { id } });

describeFn('telling the reporter (#3848)', () => {
    beforeEach(() => { send.mockReset(); send.mockResolvedValue(undefined); });

    afterAll(async () => {
        await prisma.moderationAction.deleteMany({ where: { reportId: { in: reports } } });
        await prisma.contentReport.deleteMany({ where: { id: { in: reports } } });
        await prisma.user.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    });

    it('a decision of «no action» through the console reaches the reporter, once', async () => {
        const r = await reporter({ uiLanguage: 'bg' });
        const id = await notice(r.id, 'RECEIVED');

        await runNoticeOutcomeDispatch();
        expect(mailFor(id)).toBeUndefined();

        await actOnNotice({
            reportId: id, actionKind: 'NONE', rationale: 'тайна бележка',
            actor: { kind: 'platform-key', generation: 'current' },
        });
        await runNoticeOutcomeDispatch();

        const mail = mailFor(id)!;
        expect(mail).toMatchObject({ to: r.email, purpose: 'notice-outcome' });
        expect(mail.text).toContain('Решихме да не предприемаме действие.');
        expect(mail.text).toContain('Обява: Измама');
        expect(mail.text).toContain(id);
        expect(mail.text).not.toContain('тайна бележка');
        expect((await row(id)).outcomeNotifiedAt).not.toBeNull();

        send.mockClear();
        await runNoticeOutcomeDispatch();
        expect(mailFor(id)).toBeUndefined();
    });

    it('an ACTIONED notice says we acted, in their language, and not what we did', async () => {
        const r = await reporter({ uiLanguage: 'en' });
        const id = await notice(r.id, 'ACTIONED');
        await runNoticeOutcomeDispatch();
        const { text } = mailFor(id)!;
        expect(text).toContain('We acted on it.');
        expect(text).not.toMatch(/removed|suspended|closed|моите думи/i);
    });

    it('an anonymous notice is not in the queue, and an erased reporter gets no mail', async () => {
        const anonymous = await notice(null, 'ACTIONED');
        const gone = await reporter({ pseudonymisedAt: new Date() });
        const erased = await notice(gone.id, 'REJECTED');
        await runNoticeOutcomeDispatch();
        expect(mailFor(anonymous)).toBeUndefined();
        expect(mailFor(erased)).toBeUndefined();
        expect(await row(anonymous)).toMatchObject({ outcomeAttempts: 0, outcomeFailedAt: null });
        // Terminal, so it cannot hold a place in every later batch.
        const after = await row(erased);
        expect(after.outcomeFailedAt).not.toBeNull();
        expect(after.outcomeNotifiedAt).toBeNull();
    });

    it('a failed send is not a delivery, waits an hour, stops at the limit, and does not stop the batch', async () => {
        const bad = await reporter();
        const good = await reporter();
        const failing = await notice(bad.id, 'REJECTED');
        const fine = await notice(good.id, 'REJECTED');
        send.mockImplementation(async (m: Mail) => { if (m.to === bad.email) throw new Error('smtp'); });

        await runNoticeOutcomeDispatch();
        expect(mailFor(fine)).toBeDefined();
        expect(await row(failing)).toMatchObject({
            outcomeNotifiedAt: null, outcomeAttempts: 1, outcomeFailedAt: null,
        });

        send.mockClear();
        await runNoticeOutcomeDispatch();
        expect(mailFor(failing)).toBeUndefined();

        await prisma.contentReport.update({
            where: { id: failing },
            data: { outcomeAttempts: NOTICE_OUTCOME_MAX_ATTEMPTS - 1, outcomeLastAttemptAt: new Date(0) },
        });
        await runNoticeOutcomeDispatch();
        expect(mailFor(failing)).toBeDefined();
        const after = await row(failing);
        expect(after.outcomeFailedAt).not.toBeNull();
        expect(after.outcomeNotifiedAt).toBeNull();
    });
});
