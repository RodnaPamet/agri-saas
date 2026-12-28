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
import * as net from 'node:net';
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
import { deleteExchangeMessage } from '@/app-layer/usecases/exchange-messaging';
import { deleteFarmOnTx } from '@/app-layer/usecases/farm-deletion';
import { eraseFarm } from '@/app-layer/usecases/farm-erasure';
import { FARM_DELETE_MODELS } from '@/lib/privacy/farm-erasure-registry';
import { ensureTenantDek } from '@/lib/security/tenant-key-manager';
import { WORKER_HEARTBEAT_KEY } from '@/app-layer/jobs/worker-heartbeat';
import {
    cancelAccountDeletion,
    eraseAccount,
    requestAccountDeletion,
    requestAccountDeletionOnTx,
} from '@/app-layer/usecases/account-erasure';
import { deleteOwnChannelPost } from '@/app-layer/usecases/channels';
import { planReapply } from '@/app-layer/usecases/deletion-reapply';
import { makeRequestContext } from '../helpers/make-context';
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
const farmId = (what: string) => `f-dl-${what}-${TAG}`;
/** Named for what happens to each after the copy, except `unseen`. */
const FARMS = ['deleted', 'moved', 'restored', 'erased', 'erased-unseen', 'pending', 'unseen', 'bystander'] as const;
const THREAD = `th-dl-${TAG}`;
const trade = { retracted: `em-dl-a-${TAG}`, kept: `em-dl-b-${TAG}` };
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

/** docs/runbooks/farm-restore.md, word for word. */
async function giveBack(tenantId: string): Promise<void> {
    expect(await prisma.$executeRawUnsafe(
        `UPDATE "Tenant" SET "deletedAt" = NULL, "updatedAt" = now()
          WHERE "id" = $1 AND "erasureStartedAt" IS NULL`, tenantId)).toBe(1);
}

/** Enough of Redis for one client to connect and read the heartbeat. */
async function fakeRedis() {
    const state = { beat: null as string | null, url: '', close: async () => {} };
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => {});
        socket.on('data', (data) => {
            // One reply for each command in the packet (`*<n>` starts one).
            for (const part of data.toString().split(/(?=^\*\d+\r\n)/m)) {
                const words = part.split('\r\n').filter((_w, i) => i > 0 && i % 2 === 0);
                const verb = words[0]?.toLowerCase();
                if (verb === 'get' && words[1] === WORKER_HEARTBEAT_KEY) {
                    socket.write(state.beat === null ? '$-1\r\n' : `$${state.beat.length}\r\n${state.beat}\r\n`);
                } else if (verb === 'info') socket.write('$9\r\nloading:0\r\n');
                else socket.write('+OK\r\n');
            }
        });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    state.url = `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    state.close = () => new Promise<void>((done) => {
        for (const s of sockets) s.destroy();
        server.close(() => done());
    });
    return state;
}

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

/** Redis is off in this environment, so `--write` needs the operator's word. */
function command(...args: string[]): Promise<{ code: number; out: string }> {
    return commandOn('', ...args, ...(args.includes('--write') ? ['--worker-is-stopped'] : []));
}

function commandOn(redisUrl: string, ...args: string[]): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
        execFile(
            process.execPath,
            ['--import', 'tsx', 'scripts/reapply-deletions.ts', ...args],
            {
                cwd: path.resolve(__dirname, '../..'),
                env: { ...process.env, DATABASE_URL: copyUrl, DIRECT_DATABASE_URL: copyUrl, REDIS_URL: redisUrl },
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
    const farms = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
        `SELECT t."id", t."deletedAt", t."erasedAt" IS NOT NULL AS erased, t."encryptedDek" IS NULL AS keyless,
                (SELECT count(*)::int FROM "Location" l WHERE l."tenantId" = t."id") AS blocks,
                (SELECT string_agg(x."status"::text, ',') FROM "ExchangeListing" x WHERE x."sellerTenantId" = t."id") AS listing,
                (SELECT b."published" FROM "FarmBrand" b WHERE b."tenantId" = t."id") AS published,
                (SELECT a."farmDeletedAt" FROM "FarmDiaryArchive" a WHERE a."erasedFarmId" = t."id") AS "diaryFrom",
                (SELECT a."observationCount" FROM "FarmDiaryArchive" a WHERE a."erasedFarmId" = t."id") AS observations
           FROM "Tenant" t WHERE t."id" LIKE $1 ORDER BY t."id"`, `f-dl-%-${TAG}`);
    const exchange = await db.$queryRawUnsafe(
        `SELECT "id", "deletedAt", "body" FROM "ExchangeMessage" WHERE "threadId" = $1 ORDER BY "id"`, THREAD);
    return { users, dm, post, listings, farms, exchange };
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
        const goneSince: Record<string, Date> = { moved: ago(20), restored: ago(10), erased: ago(31), pending: ago(5) };
        for (const what of FARMS) {
            const tenantId = farmId(what);
            await prisma.$executeRawUnsafe(
                `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,'Стопанство',$1,NOW())`, tenantId);
            await ensureTenantDek(tenantId);
            const block = await prisma.location.create({ data: { tenantId, name: 'Блок' } });
            await prisma.logEntry.create({
                data: {
                    tenantId, type: 'OBSERVATION', status: 'DONE', createdByUserId: id('bystander'),
                    occurredAt: ago(60), title: 'Ръжда', locations: { create: { locationId: block.id } },
                },
            });
            await prisma.farmBrand.create({ data: { tenantId, displayName: 'Стопанство', published: true } });
            await prisma.$executeRawUnsafe(
                `INSERT INTO "ExchangeListing"
                   ("id","sellerTenantId","sellerUserId","side","kind","commodity",
                    "quantityTonnes","regionCode","regionName","lat","lon","updatedAt")
                 VALUES ($1,$2,$3,'SELL'::"ExchangeSide",'CULTURE'::"ExchangeKind",
                         'wheat',10,'ZZ-99','Тест',42.1,24.7,NOW())`,
                `fl-dl-${what}-${TAG}`, tenantId, id('bystander'),
            );
            if (goneSince[what]) await prisma.$transaction((tx) => deleteFarmOnTx(tx, tenantId, goneSince[what]!));
        }
        await prisma.exchangeThread.create({
            data: {
                id: THREAD, listingId: `fl-dl-bystander-${TAG}`,
                inquirerTenantId: farmId('pending'), inquirerUserId: id('pending'),
            },
        });
        for (const m of Object.values(trade)) {
            await prisma.exchangeMessage.create({
                data: {
                    id: m, threadId: THREAD, senderTenantId: farmId('bystander'),
                    senderUserId: id('bystander'), body: 'цена',
                },
            });
        }
    });

    afterAll(async () => {
        global.fetch = realFetch;
        await copy?.$disconnect();
        await admin(`DROP DATABASE IF EXISTS "${COPY}" WITH (FORCE)`);
        fs.rmSync(folder, { recursive: true, force: true });
        await prisma.exchangeListing.deleteMany({ where: { sellerTenantId: { in: [TENANT, ...FARMS.map(farmId)] } } });
        await prisma.farmDiaryArchive.deleteMany({ where: { erasedFarmId: { in: FARMS.map(farmId) } } });
        // The immutable tables refuse a cleanup, as they should.
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
            for (const table of FARM_DELETE_MODELS) {
                await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "tenantId" LIKE $1`, `f-dl-%-${TAG}`);
            }
        });
        await prisma.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE "id" LIKE $1`, `f-dl-%-${TAG}`);
        await prisma.channel.deleteMany({ where: { id: channelId } });
        await prisma.conversation.deleteMany({ where: { id: CONV } });
        await prisma.deletionLedgerEntry.deleteMany({ where: { subjectId: { contains: TAG } } });
        await prisma.user.deleteMany({ where: { id: { endsWith: TAG } } });
    });

    it('a request pending at the copy is noted before anything else happens', async () => {
        down = false;
        await drain();
        expect((await mine()).map((e) => [e.kind, e.subjectId])).toEqual(
            [
                ...['cancelled', 'erased', 'moved', 'pending'].map((w) => ['DELETION_REQUESTED', id(w)]),
                ...['erased', 'moved', 'pending', 'restored'].map((w) => ['FARM_DELETED', farmId(w)]),
            ],
        );
    });

    it('deletions succeed while the bucket is down, and nothing is lost', async () => {
        // Asked while the ledger could not see it, copied, and withdrawn before it
        // could: the one case it has no record of.
        await prisma.user.update({ where: { id: id('unseen') }, data: { deletionRequestedAt: ago(29) } });
        // `moved` was a moderator's closure in the copy, reversed since.
        await prisma.user.update({ where: { id: id('moved') }, data: { deletionRequestedBy: 'MODERATION' } });
        await prisma.$transaction((tx) => deleteFarmOnTx(tx, farmId('unseen'), ago(3)));
        // The copy was taken while this erasure was under way.
        await prisma.tenant.update({ where: { id: farmId('erased') }, data: { erasureStartedAt: new Date() } });
        await takeCopy();
        await cancelAccountDeletion(id('unseen'));
        await giveBack(farmId('unseen'));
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
        const seller = makeRequestContext('OWNER', { tenantId: farmId('bystander'), userId: id('bystander') });
        await deleteExchangeMessage(seller, trade.retracted);

        await prisma.$transaction((tx) => deleteFarmOnTx(tx, farmId('deleted'), new Date()));
        // An operator who left `updatedAt` out: dated long before the window.
        await prisma.$executeRawUnsafe(
            `UPDATE "Tenant" SET "deletedAt" = NULL, "updatedAt" = $2 WHERE "id" = $1`, farmId('restored'), ago(10));
        // Given back and deleted again: only the later date counts.
        await giveBack(farmId('moved'));
        await prisma.$transaction((tx) => deleteFarmOnTx(tx, farmId('moved'), new Date()));
        expect((await eraseFarm(farmId('erased'))).applied).toBe(true);
        // Not even deleted in the copy.
        await prisma.$transaction((tx) => deleteFarmOnTx(tx, farmId('erased-unseen'), ago(32)));
        expect((await eraseFarm(farmId('erased-unseen'))).applied).toBe(true);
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
            ['EXCHANGE_MESSAGE_RETRACTED', trade.retracted],
            ['FARM_DELETED', farmId('deleted')],
            ['FARM_DELETED', farmId('moved')],
            ['FARM_ERASED', farmId('erased')],
            ['FARM_ERASED', farmId('erased-unseen')],
            ['FARM_RESTORED', farmId('restored')],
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
            expect(text).not.toMatch(/example\.test|Тест|Стопанство|лично|публично|цена/);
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

        // The bucket has let this one go, and the copy still knows it was sent.
        const pendingFarm = fs.readdirSync(folder, { recursive: true, encoding: 'utf8' })
            .filter((f) => f.endsWith('.json'))
            .filter((f) => fs.readFileSync(path.join(folder, f), 'utf8').includes(farmId('pending')));
        expect(pendingFarm).toHaveLength(1);
        fs.rmSync(path.join(folder, pendingFarm[0]!));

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
        expect(out).toContain(`would retract-exchange-message\t${trade.retracted}`);
        expect(out).toContain(`would delete-farm\t${farmId('deleted')}`);
        expect(out).toContain(`would delete-farm\t${farmId('moved')}`);
        expect(out).toContain(`would restore-farm\t${farmId('restored')}`);
        expect(out).toContain(`would erase-farm\t${farmId('erased')}`);
        expect(out).toContain(`would erase-farm\t${farmId('erased-unseen')}`);
        expect(out).not.toContain(farmId('pending'));
        expect(out).not.toContain(farmId('bystander'));
        expect(out).toMatch(new RegExp(`CHECK deleted farm[^\\n]*${farmId('unseen')}`));
        expect(out).not.toMatch(new RegExp(`would [^\\n]*${farmId('unseen')}`));
        expect(out).toContain('DRY RUN');
        // Named for a person to decide, and not touched.
        expect(out).toMatch(new RegExp(`CHECK [^\\n]*${id('unseen')}`));
        expect(out).not.toMatch(new RegExp(`would [^\\n]*${id('unseen')}`));
        expect(code).toBe(1);
        expect(await stateOf(copy)).toEqual(restored);
    });

    it('a window that ends early never leaves out what was taken back', async () => {
        const { out } = await command('--dir', folder, '--since', recoveryPoint, '--until', recoveryPoint);
        expect(out).toContain(`would restore-farm\t${farmId('restored')}`);
        expect(out).toContain(`would cancel\t${id('cancelled')}`);
        expect(out).not.toContain(`would delete-farm\t${farmId('deleted')}`);
    });

    it('--write makes the copy equal to the database that was lost', async () => {
        const { code, out } = await command('--dir', folder, '--since', recoveryPoint, '--write');
        expect(out).toContain('failed: 0');
        expect(code).toBe(1); // `unseen` is still waiting for somebody.
        const expected = { ...after, users: after.users.filter((u) => u.id !== id('newcomer')) };
        expect((await stateOf(copy)).users.find((u) => u.id === id('unseen'))!.deletionRequestedAt).not.toBeNull();
        // What the runbook says when nothing settles it: the 30 days start again.
        await copy.user.update({ where: { id: id('unseen') }, data: { deletionRequestedAt: new Date() } });
        await copy.tenant.update({ where: { id: farmId('unseen') }, data: { deletedAt: new Date() } });
        const settled = await command('--dir', folder, '--since', recoveryPoint, '--write');
        expect(settled.out).not.toContain(id('unseen'));
        expect(settled.out).not.toContain(farmId('unseen'));
        expect(settled.code).toBe(0);
        await copy.tenant.update({ where: { id: farmId('unseen') }, data: { deletedAt: null } });
        await copy.user.update({ where: { id: id('unseen') }, data: { deletionRequestedAt: null } });
        // The person's own request now, which reversing the closure must not clear.
        expect((await copy.user.findUnique({ where: { id: id('moved') } }))!.deletionRequestedBy).toBe('SELF');
        expect(await stateOf(copy)).toEqual(expected);
        expect(expected.users.filter((u) => u.erased).map((u) => u.id)).toEqual([id('erased'), id('erased-unasked')]);

        // The diary is printed again, and its three years still start at the deletion.
        const erasedFarms = expected.farms.filter((f) => f.erased);
        expect(erasedFarms.map((f) => [f.id, f.blocks, f.observations])).toEqual([
            [farmId('erased'), 0, 1], [farmId('erased-unseen'), 0, 1],
        ]);
        expect(erasedFarms.every((f) => +(f.diaryFrom as Date) === +(f.deletedAt as Date))).toBe(true);

        // Again: nothing left to do, and nothing done twice.
        const again = await command('--dir', folder, '--since', recoveryPoint, '--write');
        expect(again.out).toMatch(/applied: 0, failed: 0/);
        expect(await stateOf(copy)).toEqual(expected);
    });

    it('names the database it is about to change, and not the password', async () => {
        const { out } = await command('--dir', folder, '--since', recoveryPoint);
        const u = new URL(copyUrl);
        // Before anything else the command says; log lines are JSON.
        expect(out.split('\n').find((l) => !l.startsWith('{'))).toBe(`Database: ${u.host}/${COPY}`);
        expect(out).not.toContain(`${u.username}:`);
    });

    it('--write refuses while a worker runs or nobody can say, and changes nothing', async () => {
        await copy.user.update({ where: { id: id('requested') }, data: { deletionRequestedAt: null } });
        const args = ['--dir', folder, '--since', recoveryPoint, '--write'];
        const pending = async () => (await copy.user.findUnique({ where: { id: id('requested') } }))!.deletionRequestedAt;

        const unknown = await commandOn('', ...args);
        expect(unknown).toMatchObject({ code: 2, out: expect.stringMatching(/REFUSED.*stopped for 8 minutes/) });
        expect(await pending()).toBeNull();

        const redis = await fakeRedis();
        try {
            redis.beat = String(Date.now() - 30_000);
            const running = await commandOn(redis.url, ...args);
            expect(running).toMatchObject({ code: 2, out: expect.stringMatching(/REFUSED.*finished a job \d+ s ago/) });
            expect(await pending()).toBeNull();
            // A dry run changes nothing, so it may run at any time.
            expect((await commandOn(redis.url, ...args.slice(0, -1))).out).toContain(`would request\t${id('requested')}`);

            redis.beat = null; // The key has expired.
            const stopped = await commandOn(redis.url, ...args);
            expect(stopped.out).not.toContain('REFUSED');
            expect(await pending()).not.toBeNull();
        } finally {
            await redis.close();
        }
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

    it('a farm’s deletion stays while it can be given back, and goes with the farm', async () => {
        const farm = `f-dlk-${TAG}`;
        const farmKinds = async () => (await prisma.deletionLedgerEntry.findMany({
            where: { subjectId: farm }, orderBy: { at: 'asc' },
        })).map((e) => e.kind);
        const sent = () => prisma.deletionLedgerEntry.updateMany({ where: { subjectId: farm }, data: { sentAt: new Date() } });
        try {
            await prisma.$executeRawUnsafe(
                `INSERT INTO "Tenant"("id","name","slug","updatedAt","deletedAt") VALUES ($1,$1,$1,$2,$2)`, farm, ago(90));
            await noteMissingDeletions(new Date());
            await sent();
            await noteMissingDeletions(new Date());
            expect(await farmKinds()).toEqual(['FARM_DELETED']);
            // Erased so long ago that its own entry is no longer noted.
            await prisma.$executeRawUnsafe(
                `UPDATE "Tenant" SET "erasureStartedAt" = $2, "erasedAt" = $2 WHERE "id" = $1`, farm, ago(50));
            await noteMissingDeletions(new Date());
            expect(await farmKinds()).toEqual([]);
        } finally {
            await prisma.deletionLedgerEntry.deleteMany({ where: { subjectId: farm } });
            await prisma.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE "id" = $1`, farm);
        }
    });

    it('a farm given back in the same instant is noted once, and both entries go', async () => {
        const farm = `f-dlb-${TAG}`;
        const all = async () => (await prisma.deletionLedgerEntry.findMany({ where: { subjectId: farm } })).map((e) => e.kind).sort();
        try {
            await prisma.$executeRawUnsafe(
                `INSERT INTO "Tenant"("id","name","slug","updatedAt","deletedAt") VALUES ($1,$1,$1,$2,$2)`, farm, ago(60));
            await noteMissingDeletions(new Date());
            await prisma.$executeRawUnsafe(`UPDATE "Tenant" SET "deletedAt" = NULL WHERE "id" = $1`, farm);
            await noteMissingDeletions(new Date());
            expect(await all()).toEqual(['FARM_DELETED', 'FARM_RESTORED']);
            await prisma.deletionLedgerEntry.updateMany({ where: { subjectId: farm }, data: { sentAt: new Date() } });
            for (let run = 0; run < 3; run += 1) {
                await noteMissingDeletions(new Date());
                expect(await all()).toEqual([]);
            }
        } finally {
            await prisma.deletionLedgerEntry.deleteMany({ where: { subjectId: farm } });
            await prisma.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE "id" = $1`, farm);
        }
    });

    it('turned off, an entry goes after 45 days whether it was sent or not', async () => {
        const kept = { ...ledgerEnv };
        for (const k of Object.keys(ledgerEnv)) delete ledgerEnv[k];
        const network = jest.spyOn(global, 'fetch');
        const old = `${who}-off`;
        const left = async () => (await prisma.deletionLedgerEntry.findMany({ where: { subjectId: old } })).map((e) => e.kind);
        try {
            await prisma.deletionLedgerEntry.createMany({
                data: [
                    { kind: 'ERASED', subjectId: old, at: ago(46), sentAt: ago(46) },
                    { kind: 'DM_RETRACTED', subjectId: old, at: ago(46) },
                    { kind: 'POST_RETRACTED', subjectId: old, at: ago(44), sentAt: ago(44) },
                ],
            });
            expect((await runDeletionLedger()).result).toMatchObject({ success: true, details: { state: 'off' } });
            expect(await left()).toEqual(['POST_RETRACTED']);
            expect(network).not.toHaveBeenCalled();
        } finally {
            network.mockRestore();
            Object.assign(ledgerEnv, kept);
            await prisma.deletionLedgerEntry.deleteMany({ where: { subjectId: old } });
        }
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
