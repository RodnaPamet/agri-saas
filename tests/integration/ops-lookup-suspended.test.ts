/**
 * `ops.mjs lookup-suspended`, bundled and RUN against a real database (#3832).
 *
 * The bundle is built the way the image builds it and started as its own
 * process, so what is asserted is everything the operator sees: both output
 * streams, whole. "Never the address" is a claim about output nobody planned,
 * so checking only the expected line would not test it.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { build } from 'esbuild';

import { liftSuspension, suspendAccount } from '@/app-layer/usecases/account-suspension';
import { actOnNotice } from '@/app-layer/usecases/moderation';
import { lookupSuspendedAccount } from '@/app-layer/usecases/suspended-account-lookup';
import { prisma } from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';

import { DB_AVAILABLE, DB_URL } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const KEY = { kind: 'platform-key', generation: 'current' } as const;
const ROOT = path.resolve(__dirname, '../..');

describeFn('ops lookup-suspended', () => {
    // Inside the repo: the bundle's packages resolve from its node_modules.
    const bundle = path.join(ROOT, 'dist', `ops-test-${process.pid}-${randomUUID()}.mjs`);

    beforeAll(async () => {
        await build({
            bundle: true, platform: 'node', target: 'node22', format: 'esm', packages: 'external',
            absWorkingDir: ROOT, tsconfig: 'tsconfig.json', logLevel: 'silent',
            banner: {
                js: "import { createRequire as __createRequire } from 'module'; const require = __createRequire(import.meta.url);",
            },
            entryPoints: ['scripts/ops.ts'], outfile: bundle,
        });
    }, 120_000);
    afterAll(() => fs.rmSync(bundle, { force: true }));

    function run(...args: string[]) {
        const r = spawnSync(process.execPath, [bundle, ...args], {
            cwd: ROOT, encoding: 'utf8', timeout: 60_000,
            env: { ...process.env, DATABASE_URL: DB_URL, DIRECT_DATABASE_URL: DB_URL },
        });
        return { code: r.status, out: r.stdout, err: r.stderr };
    }

    async function person(): Promise<{ id: string; email: string }> {
        const id = `u-3832-${randomUUID()}`;
        const email = `${id}@example.test`;
        await prisma.user.create({ data: { id, email, emailHash: hashForLookup(email) } });
        return { id, email };
    }
    const lookup = (email: string) => run('lookup-suspended', '--email', email);

    it('prints the id and the reason, which is encrypted in the database', async () => {
        const p = await person();
        await suspendAccount({ userId: p.id, actor: KEY, reason: 'първа причина' });
        const { actionId } = await prisma.statementOfReasons.findFirstOrThrow({
            where: { recipientUserId: p.id }, select: { actionId: true },
        });
        const [raw] = await prisma.$queryRaw<{ rationale: string }[]>`
            SELECT "rationale" FROM "ModerationAction" WHERE "id" = ${actionId}`;
        expect(raw.rationale).toMatch(/^v[12]:/);

        // Typed the way a person types it.
        expect(lookup(`  ${p.email.toUpperCase()} `)).toEqual({
            code: 0, out: `account: ${p.id}\nreason: първа причина\n`, err: '',
        });
    }, 90_000);

    it('finds the reason of a suspension that decided a notice about CONTENT', async () => {
        const p = await person();
        const { id: reportId } = await prisma.contentReport.create({
            data: { subjectKind: 'LISTING', subjectId: `el-${randomUUID()}`, reasonCode: 'SCAM_OR_FRAUD' },
        });
        const { actionId } = await actOnNotice({
            reportId, actionKind: 'ACCOUNT_SUSPENDED', rationale: 'измамна обява', actor: KEY, suspendUserId: p.id,
        });
        // The row names the listing, so an account-only search misses it.
        expect(await prisma.moderationAction.findUniqueOrThrow({ where: { id: actionId }, select: { subjectKind: true } }))
            .toEqual({ subjectKind: 'LISTING' });
        expect(lookup(p.email)).toEqual({ code: 0, out: `account: ${p.id}\nreason: измамна обява\n`, err: '' });
    }, 90_000);

    it('answers with the LATEST suspension, and only while it is in force', async () => {
        const p = await person();
        await suspendAccount({ userId: p.id, actor: KEY, reason: 'стара причина' });
        await liftSuspension({ userId: p.id, actor: KEY });
        // The reason of a lifted suspension is not a reason to give anybody.
        expect(await lookupSuspendedAccount(p.email)).toEqual({ found: 'not-suspended' });
        await suspendAccount({ userId: p.id, actor: KEY, reason: 'нова причина' });
        expect(await lookupSuspendedAccount(p.email)).toEqual({
            found: 'suspended', userId: p.id, reason: 'нова причина',
        });
    });

    it('never answers with the reason of an EARLIER suspension', async () => {
        const p = await person();
        await suspendAccount({ userId: p.id, actor: KEY, reason: 'стара причина' });
        await liftSuspension({ userId: p.id, actor: KEY });
        await prisma.moderationAction.updateMany({
            where: { subjectId: p.id }, data: { createdAt: new Date(Date.now() - 3_600_000) },
        });
        const { id: reportId } = await prisma.contentReport.create({
            data: { subjectKind: 'LISTING', subjectId: `el-${randomUUID()}`, reasonCode: 'SCAM_OR_FRAUD' },
        });
        const { actionId } = await actOnNotice({
            reportId, actionKind: 'ACCOUNT_SUSPENDED', rationale: 'нова причина', actor: KEY, suspendUserId: p.id,
        });
        // CONTROL: with its statement, the new one is found.
        expect(await lookupSuspendedAccount(p.email)).toMatchObject({ reason: 'нова причина' });
        // Queueing the statement is best-effort, and without it nothing ties
        // the new decision to this person.
        await prisma.statementOfReasons.deleteMany({ where: { actionId } });
        expect(await lookupSuspendedAccount(p.email)).toEqual({ found: 'suspended', userId: p.id, reason: null });
    });

    it('a miss and an account in good standing print no id, and say which', async () => {
        const unknown = lookup(`nobody-${randomUUID()}@example.test`);
        expect(unknown).toEqual({ code: 1, out: '', err: 'No account is registered with this address.\n' });
        const p = await person();
        expect(lookup(p.email)).toEqual({ code: 1, out: '', err: 'This account is not suspended.\n' });
    }, 90_000);

    it('never prints stored ciphertext as if it were the reason', async () => {
        const p = await person();
        await suspendAccount({ userId: p.id, actor: KEY, reason: 'ще стане нечетима' });
        // A farm-key envelope on a row that belongs to no farm: nothing can open it.
        await prisma.$executeRaw`
            UPDATE "ModerationAction" SET "rationale" = 'v2:bm90LWEtcmVhbC1lbnZlbG9wZQ==' WHERE "subjectId" = ${p.id}`;
        expect(lookup(p.email)).toEqual({
            code: 1, out: `account: ${p.id}\n`, err: 'No readable reason is recorded for this suspension.\n',
        });
    }, 90_000);

    it.each([[[]], [['lookup-suspended']], [['delete-user', '--email', 'a@example.test']], [['lookup-suspended', '--email', 'not-an-address']]])(
        'a wrong call prints the usage and does nothing: %j',
        (args) => {
            expect(run(...args)).toEqual({
                code: 2, out: '', err: 'Usage: node dist/ops.mjs lookup-suspended --email <address>\n',
            });
        },
        60_000,
    );
});
