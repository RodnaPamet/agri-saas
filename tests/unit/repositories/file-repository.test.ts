/**
 * Coverage wave 22 — `FileRepository`.
 *
 * 12 uncovered functions at 20% (19.23% lines). This repository owns two
 * invariants that are load-bearing beyond the usual tenant filter:
 *
 *   1. the AV scan lifecycle — a freshly stored file must land as
 *      `scanStatus: PENDING`, and the scan sweep must only ever pick up
 *      rows that are `STORED` and `PENDING`;
 *   2. the SHA-256 dedup lookup must only match a `STORED` row, because
 *      returning a `PENDING`/`FAILED` twin hands a caller a path key with
 *      no bytes behind it.
 *
 * Both are query-shape contracts, so they are asserted on the emitted
 * `where` rather than inferred from a return value. `db` is a recording
 * double.
 */
import * as fs from 'fs';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as path from 'path';
import { FileRepository } from '@/app-layer/repositories/FileRepository';
import { makeRequestContext } from '../../helpers/make-context';
import type { PrismaTx } from '@/lib/db-context';

const ctx = makeRequestContext('EDITOR'); // tenantId: 'tenant-1', userId: 'user-1'
const OTHER_TENANT = makeRequestContext('EDITOR', { tenantId: 'tenant-2' });

function makeDb() {
    const model = () => ({
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'created' }),
        update: jest.fn().mockResolvedValue({ id: 'updated' }),
    });
    return {
        fileRecord: model(),
        evidence: model(),
        // The storage reservation: the per-farm lock, then the farm's sum.
        $executeRaw: jest.fn().mockResolvedValue(1),
        $queryRaw: jest.fn().mockResolvedValue([{ total: BigInt(0) }]),
    };
}

type FakeDb = ReturnType<typeof makeDb>;
const asTx = (db: FakeDb) => db as unknown as PrismaTx;

const argOf = (fn: jest.Mock) => fn.mock.calls[0][0];
const whereOf = (fn: jest.Mock) => fn.mock.calls[0][0].where;
const dataOf = (fn: jest.Mock) => fn.mock.calls[0][0].data;

const PENDING_INPUT = {
    pathKey: 'tenant-1/general/abc.pdf',
    originalName: 'audit-report.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    sha256: 'a'.repeat(64),
};

let db: FakeDb;
beforeEach(() => {
    db = makeDb();
});

describe('FileRepository.createPending', () => {
    it('stamps the calling tenant and uploader, and starts life as PENDING', async () => {
        // Break: taking the tenant from the caller-supplied data object.
        // The upload route parses `data` from a multipart request, so the
        // repository is the last place the tenant can be pinned honestly.
        await FileRepository.createPending(asTx(db), ctx, PENDING_INPUT);

        expect(dataOf(db.fileRecord.create)).toMatchObject({
            tenantId: 'tenant-1',
            uploadedByUserId: 'user-1',
            status: 'PENDING',
            pathKey: PENDING_INPUT.pathKey,
            sha256: PENDING_INPUT.sha256,
        });
    });

    it('follows the caller when a different tenant uploads', async () => {
        await FileRepository.createPending(asTx(db), OTHER_TENANT, PENDING_INPUT);

        expect(dataOf(db.fileRecord.create).tenantId).toBe('tenant-2');
    });

    it('falls back to the configured storage provider and the general domain', async () => {
        // Break: defaulting `domain` to undefined would drop every upload
        // into the column default, breaking the domain-prefixed path keys
        // the storage layer's `assertTenantKey` relies on.
        const previous = process.env.STORAGE_PROVIDER;
        process.env.STORAGE_PROVIDER = 's3';
        try {
            await FileRepository.createPending(asTx(db), ctx, PENDING_INPUT);

            expect(dataOf(db.fileRecord.create)).toMatchObject({
                storageProvider: 's3',
                bucket: null,
                domain: 'general',
            });
        } finally {
            if (previous === undefined) delete process.env.STORAGE_PROVIDER;
            else process.env.STORAGE_PROVIDER = previous;
        }
    });

    it('creates nothing when the farm has no room left', async () => {
        db.$queryRaw.mockResolvedValue([{ total: BigInt(6 * 1024 ** 3) }]);
        await expect(FileRepository.createPending(asTx(db), ctx, PENDING_INPUT)).rejects.toMatchObject({
            code: 'STORAGE_QUOTA_EXCEEDED',
        });
        expect(db.$executeRaw).toHaveBeenCalledTimes(1);
        expect(db.fileRecord.create).not.toHaveBeenCalled();
    });

    it('honours an explicit provider, bucket and domain', async () => {
        await FileRepository.createPending(asTx(db), ctx, {
            ...PENDING_INPUT,
            storageProvider: 'local',
            bucket: 'evidence-eu',
            domain: 'evidence',
        });

        expect(dataOf(db.fileRecord.create)).toMatchObject({
            storageProvider: 'local',
            bucket: 'evidence-eu',
            domain: 'evidence',
        });
    });
});

describe('FileRepository — status transitions', () => {
    it('records a TERMINAL scan status when a file becomes STORED', async () => {
        // This used to hardcode PENDING, justified by a comment claiming "the
        // scan sweep selects on that column". There is no such sweep — grep
        // for anything queueing on PENDING returns nothing, and nothing in
        // the codebase ever advances the column. Combined with AV_SCAN_MODE
        // defaulting to "strict" and the download gate 403-ing PENDING, that
        // made a dead-man switch: every evidence download blocked forever in
        // any deployment that didn't override the env var.
        //
        // The fix then made SKIPPED a DEFAULT ARGUMENT, which was the same
        // bug wearing a different hat: `isDownloadAllowed('SKIPPED')` is true
        // in every AV mode, so an omitted argument marked a file unscanned
        // AND downloadable — and two upload paths took it without anyone
        // choosing to. The argument is now REQUIRED. A caller that wants to
        // skip says so, in a diff a reviewer can see.
        await FileRepository.markStored(asTx(db), ctx, 'f-1', 'SKIPPED');

        expect(argOf(db.fileRecord.update).where).toEqual({ id: 'f-1' });
        expect(dataOf(db.fileRecord.update)).toMatchObject({
            status: 'STORED',
            scanStatus: 'SKIPPED',
        });
        expect(dataOf(db.fileRecord.update).storedAt).toBeInstanceOf(Date);
    });

    it('has NO default scan status — omitting it must not compile', () => {
        // The type is the enforcement; this records WHY, and fails loudly if
        // someone re-adds the default to "fix" a call site.
        const src = fs.readFileSync(
            path.join(__dirname, '../../../src/app-layer/repositories/FileRepository.ts'),
            'utf-8',
        );
        expect(src).toMatch(
            /scanStatus:\s*'CLEAN'\s*\|\s*'INFECTED'\s*\|\s*'SKIPPED'\s*\|\s*'PENDING',/,
        );
        expect(src).not.toMatch(/scanStatus:[^,)]*=\s*'/);
    });

    it('persists the scan outcome the caller resolved', async () => {
        await FileRepository.markStored(asTx(db), ctx, 'f-1', 'INFECTED');
        expect(dataOf(db.fileRecord.update)).toMatchObject({ scanStatus: 'INFECTED' });
    });

    it('marks a failed upload without touching the scan lifecycle', async () => {
        await FileRepository.markFailed(asTx(db), ctx, 'f-1');

        expect(dataOf(db.fileRecord.update)).toEqual({ status: 'FAILED' });
    });

    it('soft-deletes by status rather than removing the row', async () => {
        // Break: switching to a hard `delete`. FileRecord rows are
        // referenced by evidence links and the audit trail; erasing one
        // orphans both.
        await FileRepository.markDeleted(asTx(db), ctx, 'f-1');

        expect(dataOf(db.fileRecord.update)).toEqual({ status: 'DELETED' });
        expect(db.fileRecord.update).toHaveBeenCalledTimes(1);
    });
});

describe('FileRepository — reads', () => {
    it('requires both id and tenant to fetch a file', async () => {
        // Break: `findUnique({ where: { id } })`. File ids appear in
        // download URLs, so an id-only lookup is a cross-tenant read of
        // whatever was uploaded.
        await FileRepository.getById(asTx(db), ctx, 'f-1');

        expect(whereOf(db.fileRecord.findFirst)).toEqual({ id: 'f-1', tenantId: 'tenant-1' });
    });

    it('scopes the explicit-tenant read to the tenant it was handed', async () => {
        // The background scan worker has no RequestContext; it passes the
        // tenant explicitly. Break: ignoring the argument.
        await FileRepository.getByIdForTenant(asTx(db), 'tenant-2', 'f-1');

        expect(whereOf(db.fileRecord.findFirst)).toEqual({ id: 'f-1', tenantId: 'tenant-2' });
    });

    it('always scopes the list to the tenant and caps it', async () => {
        // Break: dropping the default `take`. The evidence library is
        // unpaginated, so an uncapped findMany streams every file row a
        // tenant has ever uploaded into memory.
        await FileRepository.listByTenant(asTx(db), ctx);

        expect(whereOf(db.fileRecord.findMany)).toEqual({ tenantId: 'tenant-1' });
        expect(argOf(db.fileRecord.findMany).take).toBe(200);
        expect(argOf(db.fileRecord.findMany).orderBy).toEqual({ createdAt: 'desc' });
    });

    it('layers status, domain and name-prefix filters on top of the tenant', async () => {
        await FileRepository.listByTenant(asTx(db), ctx, {
            status: 'STORED',
            domain: 'evidence',
            originalNamePrefix: 'Q1-',
            take: 5,
        });

        expect(whereOf(db.fileRecord.findMany)).toEqual({
            tenantId: 'tenant-1',
            status: 'STORED',
            domain: 'evidence',
            originalName: { startsWith: 'Q1-' },
        });
        expect(argOf(db.fileRecord.findMany).take).toBe(5);
    });

    it('dedups only against a STORED twin', async () => {
        // Break: matching on (tenantId, sha256) alone. A PENDING row is a
        // record of an upload that never finished — reusing its pathKey
        // hands the caller a storage key with no bytes behind it, and the
        // resulting evidence download 404s.
        await FileRepository.findBySha256(asTx(db), 'tenant-1', 'b'.repeat(64), 'logEntryFiles');

        expect(whereOf(db.fileRecord.findFirst)).toEqual({
            tenantId: 'tenant-1',
            sha256: 'b'.repeat(64),
            status: 'STORED',
            logEntryFiles: { some: {} },
        });
    });

    it('#3180 — dedups only against a record the SAME kind of owner already holds', async () => {
        // A journal photo must not adopt a farm document's record: the
        // document's delete or retention sweep would then destroy the
        // journal attachment's bytes.
        await FileRepository.findBySha256(asTx(db), 'tenant-1', 'c'.repeat(64), 'evidence');
        expect(whereOf(db.fileRecord.findFirst)).toMatchObject({ evidence: { some: {} } });
        expect(whereOf(db.fileRecord.findFirst)).not.toHaveProperty('logEntryFiles');
    });

    it('finds abandoned PENDING rows strictly older than the cutoff', async () => {
        // Break: `lte` instead of `lt`, or omitting the PENDING filter —
        // the cleanup job would start reaping successfully STORED files.
        const cutoff = new Date('2026-01-01T00:00:00.000Z');

        await FileRepository.findPendingOlderThan(asTx(db), 'tenant-1', cutoff);

        expect(whereOf(db.fileRecord.findMany)).toEqual({
            tenantId: 'tenant-1',
            status: 'PENDING',
            createdAt: { lt: cutoff },
        });
    });

    it('looks a file up by path key SCOPED TO A TENANT', async () => {
        // This used to be a deliberately global lookup, justified on the
        // grounds that "the tenant lives inside the key" and every caller
        // would validate it. That is the argument that fails the moment
        // someone adds a caller who doesn't — which is precisely what
        // happened in downloadFile. The scope is now a required argument, so
        // it cannot be omitted by accident.
        await FileRepository.getByPathKey(asTx(db), 'tenant-1/general/abc.pdf', 'tenant-1');

        expect(whereOf(db.fileRecord.findFirst)).toEqual({
            pathKey: 'tenant-1/general/abc.pdf',
            tenantId: 'tenant-1',
        });
    });
});

describe('FileRepository — AV scan lifecycle', () => {
    it('writes scan details only when there are details to write', async () => {
        // Break: `scanDetails: scanDetails` unconditionally. A CLEAN result
        // would then null out the message from a previous INFECTED verdict,
        // erasing the reason a quarantined file was quarantined.
        await FileRepository.updateScanStatus(asTx(db), 'f-1', 'CLEAN');

        expect(dataOf(db.fileRecord.update)).not.toHaveProperty('scanDetails');
        expect(dataOf(db.fileRecord.update).scanStatus).toBe('CLEAN');
        expect(dataOf(db.fileRecord.update).updatedAt).toBeInstanceOf(Date);
    });

    it('carries the detail string through when one is supplied', async () => {
        await FileRepository.updateScanStatus(asTx(db), 'f-1', 'INFECTED', 'EICAR-Test-Signature');

        expect(dataOf(db.fileRecord.update)).toMatchObject({
            scanStatus: 'INFECTED',
            scanDetails: 'EICAR-Test-Signature',
        });
    });

    it('records a clean verdict with no details', async () => {
        await FileRepository.markScanClean(asTx(db), 'f-1');

        expect(dataOf(db.fileRecord.update).scanStatus).toBe('CLEAN');
        expect(dataOf(db.fileRecord.update)).not.toHaveProperty('scanDetails');
    });

    it('records an infected verdict together with the engine’s reason', async () => {
        // Break: swapping the two verdict helpers, or passing the details
        // as the status. Either way an infected file would be recorded as
        // clean and stay downloadable.
        await FileRepository.markScanInfected(asTx(db), 'f-1', 'Trojan.Generic');

        expect(dataOf(db.fileRecord.update)).toMatchObject({
            scanStatus: 'INFECTED',
            scanDetails: 'Trojan.Generic',
        });
    });

    it('queues only STORED files awaiting a scan, oldest first, bounded', async () => {
        // Break: dropping `status: 'STORED'`. The sweep would pick up rows
        // whose bytes were never written, and every one of those scans
        // fails against a missing object.
        await FileRepository.findPendingScan(asTx(db));

        expect(whereOf(db.fileRecord.findMany)).toEqual({
            scanStatus: 'PENDING',
            status: 'STORED',
        });
        expect(argOf(db.fileRecord.findMany).orderBy).toEqual({ createdAt: 'asc' });
        expect(argOf(db.fileRecord.findMany).take).toBe(100);
    });

    it('narrows the scan queue to one tenant when asked', async () => {
        await FileRepository.findPendingScan(asTx(db), 'tenant-2');

        expect(whereOf(db.fileRecord.findMany)).toMatchObject({ tenantId: 'tenant-2' });
    });
});

describe('FileRepository — the name-addressed lookup stays deleted', () => {
    it('exposes no method that resolves a FileRecord by caller-supplied name', () => {
        // `findOwnedByTenant(db, ctx, fileName)` used to live here. It looked
        // up `OR: [{ pathKey: fileName }, { originalName: fileName }]` — the
        // only "address bytes by user-controlled display name" primitive in
        // the repo — and its three callers were routes that have since been
        // deleted as uncalled.
        //
        // Its own predecessor, `isFileOwnedByTenant`, was a genuine
        // cross-tenant read: it returned true when `Evidence.content ===
        // fileName`, and `content` is caller-supplied free text, so a user
        // could create an evidence row whose content was another tenant's
        // storage key and stream their bytes. `findOwnedByTenant` fixed that
        // by resolving through a tenant-filtered FileRecord and returning the
        // RECORD rather than a boolean.
        //
        // Removing the method outright is the stronger guarantee, and this
        // assertion is what keeps it: every surviving lookup takes an id.
        expect(
            Object.getOwnPropertyNames(FileRepository).includes('findOwnedByTenant'),
        ).toBe(false);
    });

    it('no repository method queries fileRecord by originalName', () => {
        // The shape, not just the name — a re-add under a different name is
        // the same defect. `originalName` is a display string; it must never
        // be an addressing key.
        const src = readFileSync(
            join(__dirname, '..', '..', '..', 'src', 'app-layer', 'repositories', 'FileRepository.ts'),
            'utf8',
        );
        expect(src).not.toMatch(/originalName:\s*fileName/);
        expect(src).not.toMatch(/OR:\s*\[\s*\{\s*pathKey/);
    });
});
