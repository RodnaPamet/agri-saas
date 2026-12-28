/**
 * #3762 — the parts of the deletion ledger that need no database: what a
 * restored account needs, what an object may hold, when the feature is off, and
 * what is said about a failed write.
 */
import { generateKeyPairSync } from 'node:crypto';

const ledgerEnv: Record<string, string | undefined> = {};
jest.mock('@/env', () => ({
    env: new Proxy({}, { get: (_t, p) => (typeof p === 'string' ? ledgerEnv[p] : undefined) }),
}));

const entries = { deleteMany: jest.fn().mockResolvedValue({ count: 0 }), count: jest.fn(), findMany: jest.fn() };
const rawWrite = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = {
        get deletionLedgerEntry() { return entries; },
        get $executeRaw() { return rawWrite; },
        get $executeRawUnsafe() { return rawWrite; },
    };
    return { __esModule: true, default: client, prisma: client };
});

import { runDeletionLedger } from '@/app-layer/jobs/deletion-ledger';
import { logger } from '@/lib/observability/logger';
import {
    parseLedgerEvent,
    planAccount,
    planFarm,
    serialiseLedgerEvent,
    type DeletionLedgerEvent,
} from '@/lib/privacy/deletion-ledger';
import {
    deletionLedgerConfig,
    ledgerObjectName,
    LedgerWriteError,
    openLedgerWriter,
} from '@/lib/privacy/deletion-ledger-bucket';
import { deletionLedgerCapability } from '@/lib/privacy/deletion-ledger-capability';

const d = (day: number) => new Date(Date.UTC(2026, 11, day));
const requested = (day: number): DeletionLedgerEvent =>
    ({ kind: 'DELETION_REQUESTED', subjectId: 'u1', at: d(day), requestedAt: null });
const cancelled = (day: number, of: number): DeletionLedgerEvent =>
    ({ kind: 'DELETION_CANCELLED', subjectId: 'u1', at: d(day), requestedAt: d(of) });
const erased: DeletionLedgerEvent = { kind: 'ERASED', subjectId: 'u1', at: d(20), requestedAt: null };

const farmErased: DeletionLedgerEvent = { kind: 'FARM_ERASED', subjectId: 'f1', at: d(20), requestedAt: d(1) };

const PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    .export({ type: 'pkcs8', format: 'pem' }) as string;
const KEY = JSON.stringify({ client_email: 'ledger@example.test', private_key: PRIVATE_KEY });

describe('planAccount', () => {
    const none = { deletionRequestedAt: null, pseudonymisedAt: null };
    const pending = (day: number) => ({ deletionRequestedAt: d(day), pseudonymisedAt: null });

    it.each([
        ['erased since', none, [erased], { do: 'erase' }],
        ['erased, whatever else happened', pending(1), [cancelled(3, 1), requested(4), erased], { do: 'erase' }],
        ['already erased', { deletionRequestedAt: null, pseudonymisedAt: d(5) }, [erased], { do: 'nothing' }],
        ['asked since', none, [requested(4)], { do: 'request', at: d(4) }],
        ['asked before and still pending', pending(4), [requested(4)], { do: 'nothing' }],
        ['withdrawn since', pending(1), [cancelled(3, 1)], { do: 'cancel', requestedAt: d(1) }],
        ['asked and withdrawn since', none, [requested(2), cancelled(3, 2)], { do: 'nothing' }],
        ['withdrawn and asked again', pending(1), [cancelled(3, 1), requested(4)], { do: 'request', at: d(4) }],
        // The cancellation was seen late, after the second request was made.
        ['asked again before the cancellation was seen', pending(1), [requested(4), cancelled(5, 1)], { do: 'request', at: d(4) }],
        // A copy taken later than the cancellation must not lose a newer request.
        ['a cancellation of an older request', pending(4), [cancelled(5, 1)], { do: 'nothing' }],
    ] as const)('%s', (_name, restored, events, want) => {
        expect(planAccount(restored, events)).toEqual(want);
        expect(planAccount(restored, [...events].reverse())).toEqual(want);
    });
});

describe('planFarm', () => {
    const farm = (deletedAt: Date | null, erasedAt: Date | null = null) => ({ deletedAt, erasedAt });
    const deleted = (day: number): DeletionLedgerEvent => ({ kind: 'FARM_DELETED', subjectId: 'f1', at: d(day), requestedAt: null });
    const back = (day: number, of: number): DeletionLedgerEvent => ({ kind: 'FARM_RESTORED', subjectId: 'f1', at: d(day), requestedAt: d(of) });

    it.each([
        ['deleted since', farm(null), [deleted(4)], { do: 'delete-farm', at: d(4) }],
        ['deleted before and still so', farm(d(4)), [deleted(4)], { do: 'nothing' }],
        ['given back since', farm(d(1)), [deleted(1), back(3, 1)], { do: 'restore-farm', deletedAt: d(1) }],
        ['deleted and given back since', farm(null), [deleted(2), back(3, 2)], { do: 'nothing' }],
        ['given back and deleted again', farm(d(1)), [back(3, 1), deleted(4)], { do: 'delete-farm', at: d(4) }],
        ['erased since', farm(d(1)), [deleted(1), farmErased], { do: 'erase-farm', deletedAt: d(1) }],
        ['already erased', farm(d(1), d(20)), [farmErased], { do: 'nothing' }],
    ] as const)('%s', (_name, restored, events, want) => {
        expect(planFarm(restored, events)).toEqual(want);
        expect(planFarm(restored, [...events].reverse())).toEqual(want);
    });
});

describe('one object', () => {
    it.each([requested(1), cancelled(2, 1), erased, farmErased])('reads back as it was written', (e) => {
        expect(parseLedgerEvent(serialiseLedgerEvent(e))).toEqual(e);
    });

    it.each([
        ['not JSON', 'x'],
        ['an unknown kind', '{"v":1,"kind":"OTHER","id":"u1","at":"2026-12-01T00:00:00.000Z"}'],
        ['anything extra', '{"v":1,"kind":"ERASED","id":"u1","at":"2026-12-01T00:00:00.000Z","name":"x"}'],
        ['an erased farm with no date of deletion', '{"v":1,"kind":"FARM_ERASED","id":"f1","at":"2026-12-01T00:00:00.000Z"}'],
        ['a cancellation of nothing', '{"v":1,"kind":"DELETION_CANCELLED","id":"u1","at":"2026-12-01T00:00:00.000Z"}'],
    ])('refuses %s', (_name, text) => expect(parseLedgerEvent(text)).toBeNull());

    it('gets a new name each time, dated and otherwise meaningless', () => {
        const [a, b] = [ledgerObjectName(d(3)), ledgerObjectName(d(3))];
        expect(a).toMatch(/^deletions\/2026-12-03\/2026-12-03T00-00-00-000Z-[0-9a-f]{16}\.json$/);
        expect(a).not.toBe(b);
    });
});

describe('configuration', () => {
    const set = (bucket?: string, key?: string) => {
        ledgerEnv.DELETION_LEDGER_BUCKET = bucket;
        ledgerEnv.DELETION_LEDGER_SERVICE_ACCOUNT_KEY = key;
    };
    const readable = (behind: unknown) => ({ $queryRawUnsafe: jest.fn().mockResolvedValue([{ behind }]) });

    it.each([
        ['neither', undefined, undefined, 'off'],
        ['empty', '', '', 'off'],
        ['no key', 'b-ledger', undefined, 'misconfigured'],
        ['no bucket', undefined, KEY, 'misconfigured'],
        ['a key that is not one', 'b-ledger', '{"type":"x"}', 'misconfigured'],
        ['a key that is not JSON', 'b-ledger', '/etc/key.json', 'misconfigured'],
        ['a bucket with a path', 'b-ledger/x', KEY, 'misconfigured'],
    ])('%s: %s', async (_name, bucket, key, state) => {
        set(bucket, key);
        expect(deletionLedgerConfig()).toEqual({ state });
        // It says so without asking the database.
        const db = readable(false);
        expect(await deletionLedgerCapability(db as never)).toEqual({ state });
        expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
    });

    it('both: on, and the capability reports the backlog', async () => {
        set('b-ledger', KEY);
        expect(deletionLedgerConfig().state).toBe('on');
        expect(await deletionLedgerCapability(readable(false) as never)).toEqual({ state: 'ok' });
        expect(await deletionLedgerCapability(readable(true) as never)).toEqual({ state: 'behind' });
        expect(await deletionLedgerCapability(readable(undefined) as never)).toEqual({ state: 'unknown' });
        expect(await deletionLedgerCapability(null)).toEqual({ state: 'unknown' });
        const broken = { $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('down')) };
        expect(await deletionLedgerCapability(broken as never)).toEqual({ state: 'unknown' });
    });

    it('the job with neither variable set: succeeds, says it is off once, and calls nobody', async () => {
        set(undefined, undefined);
        const real = global.fetch;
        const network = jest.fn();
        global.fetch = network as unknown as typeof fetch;
        const said = jest.spyOn(logger, 'info');
        try {
            const now = d(28);
            const { result } = await runDeletionLedger({}, now);
            await runDeletionLedger({}, now);
            expect(result).toMatchObject({
                success: true, itemsActioned: 0, details: { state: 'off', noted: 0, sent: 0, failed: 0 },
            });
            expect(network).not.toHaveBeenCalled();
            expect(said.mock.calls.filter(([m]) => m === 'deletion-ledger.off')).toHaveLength(1);
            // Nothing is noted or read for sending. Only what is too old goes.
            expect(rawWrite).not.toHaveBeenCalled();
            expect(entries.findMany).not.toHaveBeenCalled();
            expect(entries.deleteMany).toHaveBeenCalledWith({
                where: { at: { lt: new Date(now.getTime() - 45 * 86_400_000) } },
            });
        } finally {
            said.mockRestore();
            global.fetch = real;
        }
    });

    it('writes with a token for this bucket and no wider use, and names the failed step', async () => {
        set('b-ledger', KEY);
        const config = deletionLedgerConfig();
        if (config.state !== 'on') throw new Error('not on');
        const real = global.fetch;
        const calls: Array<{ url: string; init: RequestInit }> = [];
        const answers = [Response.json({ access_token: 'tok' }), Response.json({}), new Response('secret detail', { status: 403 })];
        global.fetch = (async (url: string, init: RequestInit) => {
            calls.push({ url, init });
            const next = answers.shift();
            if (!next) throw new Error('network');
            return next;
        }) as unknown as typeof fetch;
        try {
            const write = await openLedgerWriter(config);
            await write(erased);
            const refused = await write(erased).catch((e: unknown) => e);
            expect(refused).toBeInstanceOf(LedgerWriteError);
            expect(refused).toMatchObject({ step: 'upload', status: 403 });
            expect(String(refused)).not.toContain('secret detail');
            await expect(openLedgerWriter(config)).rejects.toMatchObject({ step: 'token', status: null });
        } finally {
            global.fetch = real;
        }
        const assertion = new URLSearchParams(String(calls[0]!.init.body)).get('assertion')!;
        expect(JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString())).toMatchObject({
            iss: 'ledger@example.test', scope: 'https://www.googleapis.com/auth/devstorage.read_write',
        });
        const upload = new URL(calls[1]!.url);
        expect(upload.origin + upload.pathname).toBe('https://storage.googleapis.com/upload/storage/v1/b/b-ledger/o');
        expect(upload.searchParams.get('uploadType')).toBe('media');
        expect(calls[1]!.init.headers).toMatchObject({ Authorization: 'Bearer tok' });
        expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ v: 1, kind: 'ERASED', id: 'u1', at: d(20).toISOString() });
    });
});
