/**
 * `revokeOwnSession` against a real database (#3271).
 *
 * The unit test mocks the tracker, so it proves the route's mapping and nothing
 * about the only line that enforces ownership — a `userId` inside a `where`.
 * That is exactly the kind of guard a refactor loses silently: the function
 * still returns `{ revoked: false }` for a stranger's id whether the clause is
 * there or not, UNTIL the row is actually somebody else's.
 *
 * So this exercises it with two real people and real rows, and asserts the
 * negative the way it must be asserted — by reading the OTHER person's row
 * back and finding it untouched. A test that only checked the return value
 * would pass against a function that revoked the row and reported failure.
 *
 * It also pins what makes "this device" expressible at all: `sessionVersion`
 * must NOT move. Every other revocation path in this API increments it, and an
 * increment here would turn "sign out one device" back into "sign out
 * everywhere" with the API still answering exactly as it does now.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { revokeOwnSession } from '@/lib/security/session-tracker';
import { hashForLookup } from '@/lib/security/encryption';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const TENANT = `sess-t-${TAG}`;
const ME = `sess-me-${TAG}`;
const THEM = `sess-them-${TAG}`;
const MY_SESSION = `sid-mine-${TAG}`;
const MY_OTHER_SESSION = `sid-mine2-${TAG}`;
const THEIR_SESSION = `sid-theirs-${TAG}`;

/**
 * ALWAYS-RUNNING execution status — a skipped suite is indistinguishable from
 * a passing one (CLAUDE.md, "Green is not the same as executed").
 */
describe('account session ownership — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) {
            console.warn(
                '\n[account-session-ownership] SKIPPED — no database reachable.\n' +
                '  NOT verified: that one person cannot revoke another person\'s\n' +
                '  session, and that a single-device revoke leaves\n' +
                '  User.sessionVersion alone — the two properties that make\n' +
                '  "sign out this device" different from "sign out everywhere".\n' +
                '  Set RLS_GUARDRAIL_REQUIRE_DB=1 in an environment that guarantees\n' +
                '  a database to make this a hard failure.\n',
            );
        }
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') {
            expect(DB_AVAILABLE).toBe(true);
        }
        expect(true).toBe(true);
    });
});

describeFn('revokeOwnSession — real rows, two real people', () => {
    async function session(sessionId: string, userId: string) {
        await globalPrisma.userSession.create({
            data: {
                sessionId,
                userId,
                tenantId: TENANT,
                expiresAt: new Date(Date.now() + 86_400_000),
                ipAddress: '203.0.113.7',
                userAgent: 'Agrent/1.4 (test)',
            },
        });
    }

    async function liveRow(sessionId: string) {
        return globalPrisma.userSession.findUnique({
            where: { sessionId },
            select: { revokedAt: true, revokedReason: true, userId: true },
        });
    }

    beforeAll(async () => {
        await globalPrisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
        for (const id of [ME, THEM]) {
            const email = `${id}@example.test`;
            // `emailHash` is supplied BY HAND: `globalPrisma` here is a bare
            // client, and the PII middleware that derives that column lives in
            // a `$extends` the production client carries and this one does
            // not. A fixture written through a bare client silently skips
            // every extension — the same trap that made a P8.6 test assert its
            // own plaintext.
            await globalPrisma.user.create({
                data: { id, email, emailHash: hashForLookup(email), name: id },
            });
        }
        await session(MY_SESSION, ME);
        await session(MY_OTHER_SESSION, ME);
        await session(THEIR_SESSION, THEM);
    });

    afterAll(async () => {
        try {
            await globalPrisma.userSession.deleteMany({ where: { userId: { in: [ME, THEM] } } });
            await globalPrisma.user.deleteMany({ where: { id: { in: [ME, THEM] } } });
            await globalPrisma.tenant.deleteMany({ where: { id: TENANT } });
        } finally {
            await globalPrisma.$disconnect();
        }
    });

    it('revokes my own session, with a reason an operator can read', async () => {
        const result = await revokeOwnSession({ userId: ME, sessionId: MY_OTHER_SESSION, reason: 'test: one device' });
        expect(result).toEqual({ revoked: true, sessionId: MY_OTHER_SESSION, userId: ME });
        const row = await liveRow(MY_OTHER_SESSION);
        expect(row?.revokedAt).toBeInstanceOf(Date);
        expect(row?.revokedReason).toBe('test: one device');
    });

    it('leaves my OTHER sessions alone — this is the whole point', async () => {
        // If it did not, «sign out this device» would be «sign out
        // everywhere» with a narrower name, which is the defect #3271 reports.
        expect((await liveRow(MY_SESSION))?.revokedAt).toBeNull();
    });

    it('does NOT move sessionVersion', async () => {
        const before = await globalPrisma.user.findUnique({ where: { id: ME }, select: { sessionVersion: true } });
        await revokeOwnSession({ userId: ME, sessionId: MY_SESSION, reason: 'test: version check' });
        const after = await globalPrisma.user.findUnique({ where: { id: ME }, select: { sessionVersion: true } });
        // Every other revocation path in this API increments it, and that
        // counter is why none of them can express a single device.
        expect(after?.sessionVersion).toBe(before?.sessionVersion);
    });

    it('CANNOT revoke somebody else’s session, and does not touch the row', async () => {
        const result = await revokeOwnSession({ userId: ME, sessionId: THEIR_SESSION, reason: 'test: not mine' });
        // Reported as the same nothing a nonexistent id gets…
        expect(result).toEqual({ revoked: false, sessionId: null, userId: null });
        // …and, the assertion that actually matters, the row is untouched. A
        // function that revoked it and reported failure would satisfy the line
        // above.
        const row = await liveRow(THEIR_SESSION);
        expect(row?.revokedAt).toBeNull();
        expect(row?.userId).toBe(THEM);
    });

    it('answers a nonexistent session identically', async () => {
        const result = await revokeOwnSession({ userId: ME, sessionId: `sid-nowhere-${TAG}`, reason: 'test: absent' });
        expect(result).toEqual({ revoked: false, sessionId: null, userId: null });
    });

    it('is idempotent on a session of mine that is already revoked', async () => {
        const again = await revokeOwnSession({ userId: ME, sessionId: MY_OTHER_SESSION, reason: 'test: twice' });
        // `revoked: false` WITH the id — not a refusal, and distinguishable
        // from the two cases above precisely because the id comes back.
        expect(again).toEqual({ revoked: false, sessionId: MY_OTHER_SESSION, userId: ME });
        // The first revocation's reason survives: a retry must not rewrite
        // when or why the session ended.
        expect((await liveRow(MY_OTHER_SESSION))?.revokedReason).toBe('test: one device');
    });
});
