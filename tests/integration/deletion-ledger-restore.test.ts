/**
 * #3762 — the whole promise on two databases: take a copy, delete, lose the
 * original, apply the ledger to the copy, and compare.
 *
 * The deletions are the product's own (`requestAccountDeletion`,
 * `eraseAccount`, `deleteDirectMessage`, …) and the ledger's bucket is the one
 * thing replaced: a `fetch` that answers as Google does and writes each object
 * to a folder. The copy is a second Postgres database, and the operator's
 * command runs against it as its own process, as it will on the server.
 *
 * In between, the bucket is down. A deletion must not notice, and nothing
 * may be missing once it is back.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';

const ledgerEnv: Record<string, string | undefined> = {};
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get: (t, p) => (typeof p === 'string' && p.startsWith('DELETION_LEDGER_') ? ledgerEnv[p] : Reflect.get(t, p)),
        }),
    };
});

import prisma from '@/lib/prisma';
import { noteMissingDeletions, runDeletionLedger } from '@/app-layer/jobs/deletion-ledger';
import {
    cancelAccountDeletion,
    eraseAccount,
    requestAccountDeletion,
    requestAccountDeletionOnTx,
} from '@/app-layer/usecases/account-erasure';
import { deleteOwnChannelPost } from '@/app-layer/usecases/channels';
import { planReapply } from '@/app-layer/usecases/deletion-reapply';
import { deleteDirectMessage } from '@/app-layer/usecases/direct-messages';
import { parseLedgerEvent } from '@/lib/privacy/deletion-ledger';
import { deletionLedgerCapability } from '@/lib/privacy/deletion-ledger-capability';

import { adminConnectionString, assertIsTestDatabase, getDbName } from '../helpers/db';
import { DB_AVAILABLE, DB_URL } from './db-helper';

jest.setTimeout(240_000);
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const id = (who: string) => `u-dl-${who}-${TAG}`;

const PEOPLE = [
    'erased', 'erased-unasked', 'requested', 'cancelled', 'moved', 'pending', 'unseen', 'bystander',
] as const;
const CONV = `cv-dl-${TAG}`;
const TENANT = `t-dl-${TAG}`;
const messages = { retracted: `dm-dl-a-${TAG}`, kept: `dm-dl-b-${TAG}` };
const posts = { retracted: `cp-dl-a-${TAG}`, kept: `cp-dl-b-${TAG}` };
let channelId = '';

const COPY = `${getDbName(DB_URL)}_restored`;
const copyUrl = (() => {
    const u = new URL(DB_URL);
    u.pathname = `/${COPY}`;
    return u.toString();
})();
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'deletion-ledger-'));

/** The bucket. `down` answers 503 to every upload. */
let down = true;
let uploads = 0;
const realFetch = global.fetch;
const fakeGoogle = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === 'oauth2.googleapis.com') return Response.json({ access_token: 'test-token' });
    if (url.host !== 'storage.googleapis.com') return realFetch(input, init);
    uploads += 1;
    if (down) return new Response('unavailable', { status: 503 });
    const file = path.join(folder, url.searchParams.get('name')!);
    // As the create-only key would answer: never over an existing object.
    if (fs.existsSync(file)) return new Response('forbidden', { status: 403 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(init!.body));
    return Response.json({});
}) as typeof fetch;

async function admin(sql: string, params: unknown[] = []): Promise<void> {
    const c = new Client({ connectionString: adminConnectionString() });
    await c.connect();
    try {
        await c.query(sql, params);
    } finally {
        await c.end();
    }
}

/** The recovery point: a second database holding exactly what this one holds now. */
async function takeCopy(): Promise<void> {
    assertIsTestDatabase(DB_URL, 'deletion-ledger-restore');
    await prisma.$disconnect(); // A template may have no sessions; the next query reconnects.
    await admin(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [getDbName(DB_URL)],
    );
    await admin(`DROP DATABASE IF EXISTS "${COPY}" WITH (FORCE)`);
    await admin(`CREATE DATABASE "${COPY}" TEMPLATE "${getDbName(DB_URL)}"`);
}

function command(...args: string[]): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
        execFile(
            process.execPath,
            ['--import', 'tsx', 'scripts/reapply-deletions.ts', ...args],
            {
                cwd: path.resolve(__dirname, '../..'),
                env: { ...process.env, DATABASE_URL: copyUrl, DIRECT_DATABASE_URL: copyUrl, REDIS_URL: '' },
                timeout: 120_000,
            },
            (err, stdout, stderr) => resolve({
                code: err ? Number((err as { code?: unknown }).code ?? -1) : 0, out: `${stdout}\n${stderr}`,
            }),
        );
    });
}

/** Everything the ledger is about, in a form two databases can be compared by. */
async function stateOf(db: PrismaClient) {
    const users = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
        `SELECT "id", "deletionRequestedAt", "pseudonymisedAt" IS NOT NULL AS erased,
                "nameEncrypted" IS NULL AS nameless
           FROM "User" WHERE "id" LIKE $1 ORDER BY "id"`, `u-dl-%-${TAG}`);
    const dm = await db.$queryRawUnsafe(
        `SELECT "id", "deletedAt", "body" = '' AS emptied, "linkTitle" FROM "DirectMessage"
          WHERE "conversationId" = $1 ORDER BY "id"`, CONV);
    const post = await db.$queryRawUnsafe(
        `SELECT "id", "deletedAt", "body", "attachmentKey" FROM "ChannelPost" WHERE "channelId" = $1 ORDER BY "id"`,
        channelId);
    const listings = await db.$queryRawUnsafe(
        `SELECT "id", "suppressedForDeletionAt" IS NOT NULL AS hidden, "sellerUserId" LIKE 'erased-%' AS nobody
           FROM "ExchangeListing" WHERE "sellerTenantId" = $1 ORDER BY "id"`, TENANT);
    return { users, dm, post, listings };
}

async function drain(): Promise<void> {
    // Another suite's rows may share this database, and a run takes 200.
    for (let i = 0; i < 20; i += 1) {
        await runDeletionLedger();
        if (await prisma.deletionLedgerEntry.count({ where: { sentAt: null } }) === 0) return;
    }
    throw new Error('the backlog did not drain');
}

const mine = () => prisma.deletionLedgerEntry.findMany({
    where: { subjectId: { contains: TAG } }, orderBy: [{ kind: 'asc' }, { subjectId: 'asc' }],
});

describeFn('#3762 — a restore, and the deletions made after it', () => {
    let copy: PrismaClient;
    let recoveryPoint = '';
    let after: Awaited<ReturnType<typeof stateOf>>;

    beforeAll(async () => {
        global.fetch = fakeGoogle;
        ledgerEnv.DELETION_LEDGER_BUCKET = 'test-ledger';
        ledgerEnv.DELETION_LEDGER_SERVICE_ACCOUNT_KEY = JSON.stringify({
            client_email: 'ledger@example.test',
            private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
                .export({ type: 'pkcs8', format: 'pem' }),
        });

        const asked: Record<string, Date> = { erased: ago(31), cancelled: ago(20), moved: ago(25), pending: ago(5) };
        for (const who of PEOPLE) {
            await prisma.user.create({
                data: {
                    id: id(who), email: `dl-${who}-${TAG}@example.test`, name: 'Тест Тестов',
                    deletionRequestedAt: asked[who] ?? null,
                },
            });
        }
        await prisma.conversation.create({
            data: {
                id: CONV, state: 'ACCEPTED', initiatedByUserId: id('bystander'), lastMessageAt: new Date(),
                participants: { create: [{ userId: id('bystander') }, { userId: id('pending') }] },
            },
        });
        for (const m of Object.values(messages)) {
            await prisma.directMessage.create({
                data: {
                    id: m, conversationId: CONV, senderUserId: id('bystander'), body: 'лично',
                    linkUrl: 'https://example.test/', linkTitle: 'заглавие',
                },
            });
        }
        channelId = (await prisma.channel.create({
            data: { key: `crop:dl-${TAG}`, nameBg: 'Тест', nameEn: 'T', kind: 'CROP' }, select: { id: true },
        })).id;
        for (const p of Object.values(posts)) {
            await prisma.channelPost.create({
                data: { id: p, channelId, authorUserId: id('bystander'), body: 'публично' },
            });
        }
        for (const who of ['erased-unasked', 'requested', 'bystander']) {
            await prisma.$executeRawUnsafe(
                `INSERT INTO "ExchangeListing"
                   ("id","sellerTenantId","sellerUserId","side","kind","commodity",
                    "quantityTonnes","regionCode","regionName","lat","lon","updatedAt")
                 VALUES ($1,$2,$3,'SELL'::"ExchangeSide",'CULTURE'::"ExchangeKind",
                         'wheat',10,'ZZ-99','Тест',42.1,24.7,NOW())`,
                `l-dl-${who}-${TAG}`, TENANT, id(who),
            );
        }
    });

    afterAll(async () => {
        global.fetch = realFetch;
        await copy?.$disconnect();
        await admin(`DROP DATABASE IF EXISTS "${COPY}" WITH (FORCE)`);
        fs.rmSync(folder, { recursive: true, force: true });
        await prisma.exchangeListing.deleteMany({ where: { sellerTenantId: TENANT } });
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.conversation.deleteMany({ where: { id: CONV } });
        await prisma.deletionLedgerEntry.deleteMany({ where: { subjectId: { contains: TAG } } });
        await prisma.user.deleteMany({ where: { id: { endsWith: TAG } } });
    });

    it('a request pending at the copy is noted before anything else happens', async () => {
        down = false;
        await drain();
        expect((await mine()).map((e) => [e.kind, e.subjectId])).toEqual(
            ['cancelled', 'erased', 'moved', 'pending'].map((w) => ['DELETION_REQUESTED', id(w)]),
        );
    });

    it('deletions succeed while the bucket is down, and nothing is lost', async () => {
        // Asked while the ledger could not see it, copied, and withdrawn before it
        // could: the one case it has no record of.
        await prisma.user.update({ where: { id: id('unseen') }, data: { deletionRequestedAt: ago(29) } });
        // `moved` was a moderator's closure in the copy, reversed since.
        await prisma.user.update({ where: { id: id('moved') }, data: { deletionRequestedBy: 'MODERATION' } });
        await takeCopy();
        await cancelAccountDeletion(id('unseen'));
        recoveryPoint = new Date().toISOString();
        down = true;

        expect((await eraseAccount(id('erased'))).applied).toBe(true);
        // Asked after the copy and erased since: the copy has no request at all.
        await prisma.$transaction((tx) => requestAccountDeletionOnTx(tx, id('erased-unasked'), 'SELF', ago(31)));
        expect((await eraseAccount(id('erased-unasked'))).applied).toBe(true);
        expect((await requestAccountDeletion(id('requested'))).applied).toBe(true);
        expect((await cancelAccountDeletion(id('cancelled'))).wasRequested).toBe(true);
        // Withdrawn and asked again: only the later date counts.
        await prisma.user.update({
            where: { id: id('moved') }, data: { deletionRequestedAt: null, deletionRequestedBy: null },
        });
        await requestAccountDeletion(id('moved'));
        const ctx = { requestId: 'r', userId: id('bystander'), email: 'b@example.test' };
        await deleteDirectMessage(ctx, messages.retracted);
        await deleteOwnChannelPost(ctx, posts.retracted);
        // Somebody the copy has never heard of.
        await prisma.user.create({ data: { id: id('newcomer'), email: `dl-new-${TAG}@example.test` } });
        await requestAccountDeletion(id('newcomer'));

        const before = uploads;
        const { result } = await runDeletionLedger();
        expect(result.details).toMatchObject({ state: 'on', sent: 0, failed: 3 });
        expect(uploads - before).toBe(3); // It gives up on a bucket that is down.
        const waiting = (await mine()).filter((e) => e.sentAt === null);
        expect(waiting.map((e) => [e.kind, e.subjectId])).toEqual([
            ['DELETION_CANCELLED', id('cancelled')],
            ['DELETION_REQUESTED', id('moved')],
            ['DELETION_REQUESTED', id('newcomer')],
            ['DELETION_REQUESTED', id('requested')],
            ['DM_RETRACTED', messages.retracted],
            ['ERASED', id('erased')],
            ['ERASED', id('erased-unasked')],
            ['POST_RETRACTED', posts.retracted],
        ]);
        // Watched: not yet, and then yes.
        expect(await deletionLedgerCapability(prisma)).toEqual({ state: 'ok' });
        expect(await deletionLedgerCapability(prisma, new Date(Date.now() + 20 * 60_000))).toEqual({ state: 'behind' });

        down = false;
        await drain();
        expect((await mine()).every((e) => e.sentAt !== null)).toBe(true);
        expect(await deletionLedgerCapability(prisma, new Date(Date.now() + 20 * 60_000))).toEqual({ state: 'ok' });

        // And an idle run notes nothing twice and does not call Google.
        const idle = uploads;
        expect((await runDeletionLedger()).result.details).toMatchObject({ noted: 0, sent: 0 });
        expect(uploads).toBe(idle);
        after = await stateOf(prisma);
    });

    it('asks nothing of the database the deletions were made in', async () => {
        const events = fs.readdirSync(folder, { recursive: true, encoding: 'utf8' })
            .filter((f) => f.endsWith('.json'))
            .map((f) => parseLedgerEvent(fs.readFileSync(path.join(folder, f), 'utf8'))!)
            .filter((e) => e.subjectId.includes(TAG));
        expect(events.length).toBeGreaterThanOrEqual(12);
        expect(await planReapply(events)).toMatchObject({ steps: [], notThere: 0 });
    });

    it('the objects hold ids, kinds and times, and nothing else', () => {
        const files = fs.readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'));
        expect(files.length).toBeGreaterThanOrEqual(12);
        for (const f of files) {
            const text = fs.readFileSync(path.join(folder, f), 'utf8');
            expect(Object.keys(JSON.parse(text)).filter((k) => !['v', 'kind', 'id', 'at', 'requestedAt'].includes(k))).toEqual([]);
            expect(text).not.toMatch(/example\.test|Тест|лично|публично/);
            // Names reach access logs, so they name nobody.
            expect(f).not.toContain(TAG);
        }
    });

    it('the dry run says what it would do and changes nothing', async () => {
        copy = new PrismaClient({ adapter: new PrismaPg({ connectionString: copyUrl }) });
        const restored = await stateOf(copy);
        // The control: the copy really is the older one.
        expect(restored).not.toEqual({ ...after, users: after.users.filter((u) => u.id !== id('newcomer')) });
        expect(restored.users.some((u) => u.erased)).toBe(false);

        const { code, out } = await command('--dir', folder, '--since', recoveryPoint);
        expect(out).toContain(`would erase\t${id('erased')}`);
        expect(out).toContain(`would erase\t${id('erased-unasked')}`);
        expect(out).toContain(`would request\t${id('requested')}`);
        expect(out).toContain(`would request\t${id('moved')}`);
        expect(out).toContain(`would cancel\t${id('cancelled')}`);
        expect(out).toContain(`would retract-message\t${messages.retracted}`);
        expect(out).toContain(`would retract-post\t${posts.retracted}`);
        expect(out).not.toContain(id('pending'));
        expect(out).not.toContain(id('bystander'));
        expect(out).toContain('DRY RUN');
        // Named for a person to decide, and not touched.
        expect(out).toMatch(new RegExp(`CHECK [^\\n]*${id('unseen')}`));
        expect(out).not.toMatch(new RegExp(`would [^\\n]*${id('unseen')}`));
        expect(code).toBe(1);
        expect(await stateOf(copy)).toEqual(restored);
    });

    it('--write makes the copy equal to the database that was lost', async () => {
        const { code, out } = await command('--dir', folder, '--since', recoveryPoint, '--write');
        expect(out).toContain('failed: 0');
        expect(code).toBe(1); // `unseen` is still waiting for somebody.
        const expected = { ...after, users: after.users.filter((u) => u.id !== id('newcomer')) };
        expect((await stateOf(copy)).users.find((u) => u.id === id('unseen'))!.deletionRequestedAt).not.toBeNull();
        // What the runbook says when nothing settles it: the 30 days start again.
        await copy.user.update({ where: { id: id('unseen') }, data: { deletionRequestedAt: new Date() } });
        const settled = await command('--dir', folder, '--since', recoveryPoint, '--write');
        expect(settled.out).not.toContain(id('unseen'));
        await copy.user.update({ where: { id: id('unseen') }, data: { deletionRequestedAt: null } });
        // The person's own request now, which reversing the closure must not clear.
        expect((await copy.user.findUnique({ where: { id: id('moved') } }))!.deletionRequestedBy).toBe('SELF');
        expect(await stateOf(copy)).toEqual(expected);
        expect(expected.users.filter((u) => u.erased).map((u) => u.id)).toEqual([id('erased'), id('erased-unasked')]);

        // Again: nothing left to do, and nothing done twice.
        const again = await command('--dir', folder, '--since', recoveryPoint, '--write');
        expect(again.out).toMatch(/applied: 0, failed: 0/);
        expect(await stateOf(copy)).toEqual(expected);
    });

    it.each([
        ['no time', ['--dir', folder]],
        ['a mistyped option', ['--dir', folder, '--sicne', '2026-12-21T09:30:00Z']],
        ['a time without its zone', ['--dir', folder, '--since', '2026-12-21T09:30:00']],
        ['a folder with no records', ['--dir', path.resolve(__dirname, '../../deploy'), '--since', '2026-12-21T09:30:00Z']],
    ])('refuses %s', async (_what, args) => {
        expect((await command(...args, '--write')).code).toBe(2);
    });

    it('a record it cannot read is named and fails the run', async () => {
        fs.writeFileSync(path.join(folder, 'deletions', 'broken.json'), '{"v":1,"kind":"ERASED"}');
        const { code, out } = await command('--dir', folder, '--since', recoveryPoint);
        expect(out).toContain('broken.json');
        expect(code).toBe(1);
    });
});

describeFn('#3762 — how long an entry is kept', () => {
    const who = `u-dlk-${TAG}`;
    const kinds = async () => (await prisma.deletionLedgerEntry.findMany({
        where: { subjectId: who }, orderBy: { at: 'asc' },
    })).map((e) => e.kind);
    const markSent = () => prisma.deletionLedgerEntry.updateMany({
        where: { subjectId: who }, data: { sentAt: new Date() },
    });

    afterAll(async () => {
        await prisma.deletionLedgerEntry.deleteMany({ where: { subjectId: who } });
        await prisma.user.deleteMany({ where: { id: who } });
    });

    it('a pending request stays at any age, so a late cancellation is still recognised', async () => {
        await prisma.user.create({
            data: { id: who, email: `dlk-${TAG}@example.test`, deletionRequestedAt: ago(90) },
        });
        await noteMissingDeletions(new Date());
        await markSent();
        await noteMissingDeletions(new Date());
        expect(await kinds()).toEqual(['DELETION_REQUESTED']);

        await cancelAccountDeletion(who);
        // The job has stopped, and readyz says so for a withdrawal too.
        expect(await deletionLedgerCapability(prisma, new Date(Date.now() + 20 * 60_000))).toEqual({ state: 'behind' });
        // The same run notes the cancellation and lets the old request go.
        await noteMissingDeletions(new Date());
        expect(await kinds()).toEqual(['DELETION_CANCELLED']);
        await noteMissingDeletions(new Date());
        expect(await kinds()).toEqual(['DELETION_CANCELLED']);
    });

    it('an entry outlives its 45 days only while it has not been sent', async () => {
        const later = new Date(Date.now() + 46 * DAY);
        await noteMissingDeletions(later);
        expect(await kinds()).toEqual(['DELETION_CANCELLED']);
        await markSent();
        await noteMissingDeletions(later);
        expect(await kinds()).toEqual([]);
    });
});
