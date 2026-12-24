/**
 * A file the malware scanner refused is never opened: not by a parser, not by
 * a model, and not later by a job. And nothing of it stays in the farm's
 * storage.
 *
 * Only the scanner's verdict, the model readers and the queue are doubles. The
 * ingest, the storage provider, the rows and both import jobs are the real
 * ones, because the question is what is left behind after a refusal, and a
 * mocked ingest cannot answer it.
 */
process.env.STORAGE_PROVIDER = 'local';

import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

type Verdict = 'CLEAN' | 'INFECTED' | 'SKIPPED' | 'PENDING';

/** What the scanner answers. A list is used up one call at a time. */
let mockVerdicts: Verdict[] = ['CLEAN'];
const mockNextVerdict = () => (mockVerdicts.length > 1 ? mockVerdicts.shift()! : mockVerdicts[0]);
jest.mock('@/lib/storage/av-scan', () => ({
    ...jest.requireActual('@/lib/storage/av-scan'),
    scanUploadedBuffer: async () => mockNextVerdict(),
    scanUploadedBufferDetailed: async () => ({ status: mockNextVerdict() }),
}));

// `strict` is what production runs, and the mode in which a file whose scan
// failed may not be served.
let mockScanMode: string | undefined;
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get: (target, key) => (key === 'AV_SCAN_MODE' ? mockScanMode : Reflect.get(target, key)),
        }),
    };
});

const mockEnqueue = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    ...jest.requireActual('@/app-layer/jobs/queue'),
    enqueue: (...args: unknown[]) => mockEnqueue(...args),
}));
jest.mock('@/app-layer/usecases/soil', () => ({ enqueueParcelSoilFetch: jest.fn() }));

const mockReadInvoice = jest.fn();
jest.mock('@/app-layer/ai/invoice-reader', () => ({
    ...jest.requireActual('@/app-layer/ai/invoice-reader'),
    readInvoice: (...a: unknown[]) => mockReadInvoice(...a),
    invoiceReaderAvailable: () => true,
}));
const mockReadLeaflet = jest.fn();
jest.mock('@/app-layer/ai/promotion-leaflet-reader', () => ({
    ...jest.requireActual('@/app-layer/ai/promotion-leaflet-reader'),
    readPromotionLeaflet: (...a: unknown[]) => mockReadLeaflet(...a),
    leafletReaderAvailable: () => true,
}));
jest.mock('@/app-layer/ai/platform-budget', () => ({
    ...jest.requireActual('@/app-layer/ai/platform-budget'),
    isPlatformAiSpendAllowed: async () => true,
}));
jest.mock('@/app-layer/ai/budget', () => ({
    ...jest.requireActual('@/app-layer/ai/budget'),
    assertAiBudget: jest.fn(async () => undefined),
}));
jest.mock('@/app-layer/ai/usage', () => ({
    ...jest.requireActual('@/app-layer/ai/usage'),
    recordAiUsage: jest.fn(async () => undefined),
}));

let mockRouteCtx: unknown;
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: async () => mockRouteCtx,
}));

import type { PrismaClient } from '@prisma/client';
import JSZip from 'jszip';
import { NextRequest } from 'next/server';
import { Readable } from 'node:stream';

import { POST as stageEvidenceArchive } from '@/app/api/t/[tenantSlug]/evidence/imports/route';
import { runEvidenceImport } from '@/app-layer/jobs/evidence-import';
import { runLocationSpatialImport } from '@/app-layer/jobs/spatial-import';
import type { EvidenceImportPayload, SpatialImportJobPayload } from '@/app-layer/jobs/types';
import type { RequestContext } from '@/app-layer/types';
import { uploadCostInvoice } from '@/app-layer/usecases/cost-entry';
import { uploadEvidenceFile } from '@/app-layer/usecases/evidence';
import { scanInvoice } from '@/app-layer/usecases/invoice-scan';
import { uploadLogEntryPhoto } from '@/app-layer/usecases/journal';
import { scanPromotionLeaflet } from '@/app-layer/usecases/promotion-leaflet-scan';
import { stageLocationSpatialImport } from '@/app-layer/usecases/spatial-import';
import { registerEncryptionMiddleware } from '@/lib/db/encryption-middleware';
import { getPermissionsForRole } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { buildTenantObjectKey, getStorageProvider, type StorageDomain } from '@/lib/storage';
import { computePermissions } from '@/lib/tenant-context';

import { prismaTestClient } from '../helpers/db';
import { minimalPdf } from '../helpers/minimal-pdf';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const pdf = () => new File([new Uint8Array(minimalPdf())], 'invoice.pdf', { type: 'application/pdf' });
const geojson = () => Buffer.from(JSON.stringify({
    type: 'FeatureCollection',
    features: [{
        type: 'Feature',
        properties: { name: 'Test field' },
        geometry: { type: 'Polygon', coordinates: [[[0, 0], [0, 0.01], [0.01, 0.01], [0.01, 0], [0, 0]]] },
    }],
}));
async function zip(names: string[]): Promise<Buffer> {
    const z = new JSZip();
    names.forEach((n, i) => z.file(n, `note ${i}`));
    return z.generateAsync({ type: 'nodebuffer' });
}

describeFn('a file the scanner refused is never opened', () => {
    let db: PrismaClient;
    let ctx: RequestContext;
    let locationId = '';
    let write: jest.SpyInstance;
    let read: jest.SpyInstance;

    beforeAll(async () => {
        db = prismaTestClient();
        await db.$connect();
        registerEncryptionMiddleware(prisma);
    });
    beforeEach(async () => {
        mockVerdicts = ['CLEAN'];
        mockScanMode = 'strict';
        mockEnqueue.mockReset().mockResolvedValue({ id: 'job-1' });
        mockReadInvoice.mockReset().mockResolvedValue({
            read: {
                isInvoice: true,
                lines: [{
                    category: 'FUEL', amount: 1, currency: 'EUR', incurredOn: '2026-10-15',
                    supplier: null, description: 'Test', commodity: null,
                }],
                unreadableLineCount: 0,
            },
            usage: { model: 'claude-sonnet-4-6', promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        });
        mockReadLeaflet.mockReset().mockResolvedValue({
            refused: false,
            read: { isLeaflet: true, companyName: null, offers: [], unreadableOfferCount: 0 },
            usage: { model: 'claude-sonnet-4-6', promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        });
        const s = `refused-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const tenant = await createTenantWithDek({ name: 'Test', slug: s });
        const user = await db.user.create({ data: { email: `${s}@example.com`, name: 'Test' } });
        await db.tenantMembership.create({ data: { userId: user.id, tenantId: tenant.id, role: 'ADMIN', status: 'ACTIVE' } });
        locationId = (await db.location.create({ data: { tenantId: tenant.id, name: 'Test' } })).id;
        ctx = {
            requestId: s, userId: user.id, tenantId: tenant.id, tenantSlug: s, role: 'ADMIN',
            permissions: computePermissions('ADMIN'), appPermissions: getPermissionsForRole('ADMIN'),
        };
        mockRouteCtx = ctx;
        write = jest.spyOn(getStorageProvider(), 'write');
        read = jest.spyOn(getStorageProvider(), 'readStream');
    });
    afterEach(() => { write.mockRestore(); read.mockRestore(); });
    afterAll(async () => { await db.$disconnect(); });

    const records = () => db.fileRecord.findMany({ where: { tenantId: ctx.tenantId } });

    /** A file that is already stored, with the verdict the row carries today. */
    async function storedFile(scanStatus: Verdict, body: Buffer, mimeType: string, name: string, domain: StorageDomain = 'temp') {
        const pathKey = buildTenantObjectKey(ctx.tenantId, domain, name);
        const w = await getStorageProvider().write(pathKey, Readable.from(body), { mimeType });
        const row = await db.fileRecord.create({
            data: {
                tenantId: ctx.tenantId, pathKey, originalName: name, mimeType, sizeBytes: w.sizeBytes,
                sha256: w.sha256, status: 'STORED', storedAt: new Date(), storageProvider: 'local',
                domain, scanStatus, uploadedByUserId: ctx.userId,
            },
        });
        return { id: row.id, pathKey };
    }
    const document = async (fileRecordId: string) => (await db.farmDocument.create({
        data: { tenantId: ctx.tenantId, name: 'Test', fileRecordId, uploadedByUserId: ctx.userId, retention: 'P1Y' },
    })).id;
    const journalEntry = async () => (await db.logEntry.create({
        data: { tenantId: ctx.tenantId, type: 'OBSERVATION', occurredAt: new Date(), title: 'Test', createdByUserId: ctx.userId },
    })).id;
    const postArchive = async () => {
        const form = new FormData();
        form.set('file', new File([new Uint8Array(await zip(['a.txt']))], 'bundle.zip', { type: 'application/zip' }));
        const res = await stageEvidenceArchive(
            new NextRequest('http://localhost/api/t/test/evidence/imports', { method: 'POST', body: form, headers: { 'content-length': '1000' } }),
            { params: Promise.resolve({ tenantSlug: 'test' }) } as never,
        );
        return { status: res.status, code: (await res.json())?.error?.code as string | undefined };
    };

    /** Every upload that is afterwards opened, and what "opened" means for it. */
    const UPLOADS: Array<{ name: string; run: () => Promise<unknown>; opened: () => jest.Mock }> = [
        { name: 'an invoice to read', run: () => scanInvoice(ctx, { file: pdf() }), opened: () => mockReadInvoice },
        { name: 'a leaflet to read', run: () => scanPromotionLeaflet(ctx, { file: pdf() }), opened: () => mockReadLeaflet },
        {
            name: 'a boundary file',
            run: () => stageLocationSpatialImport(ctx, locationId, { filename: 'f.geojson', buffer: geojson() }),
            opened: () => mockEnqueue,
        },
        {
            name: 'an evidence archive',
            run: async () => {
                const r = await postArchive();
                if (r.status !== 202) throw Object.assign(new Error('refused'), { code: r.code, status: r.status });
            },
            opened: () => mockEnqueue,
        },
    ];

    describe.each(UPLOADS)('$name', ({ run, opened }) => {
        it('refused as infected: not opened, not written, not recorded', async () => {
            mockVerdicts = ['INFECTED'];
            const outcome = await run().then(() => 'accepted', (e: { code?: string }) => e.code);
            expect({ outcome, opened: opened().mock.calls.length, written: write.mock.calls.length, rows: (await records()).length })
                .toEqual({ outcome: 'UPLOAD_INFECTED', opened: 0, written: 0, rows: 0 });
        });
        it('the scanner is down under strict: not opened, not written, not recorded', async () => {
            mockVerdicts = ['PENDING'];
            const outcome = await run().then(() => 'accepted', (e: { code?: string }) => e.code);
            expect({ outcome, opened: opened().mock.calls.length, written: write.mock.calls.length, rows: (await records()).length })
                .toEqual({ outcome: 'UPLOAD_SCANNER_UNAVAILABLE', opened: 0, written: 0, rows: 0 });
        });
        it.each(['CLEAN', 'SKIPPED'] as const)('control: %s is opened', async (verdict) => {
            mockVerdicts = [verdict];
            await run();
            expect(opened()).toHaveBeenCalledTimes(1);
            expect((await records()).map((r) => r.scanStatus)).toEqual([verdict]);
        });
    });

    describe('an invoice that is already stored', () => {
        it.each([['INFECTED', 'FILE_SCAN_REJECTED'], ['PENDING', 'FILE_SCAN_PENDING']] as const)(
            '%s is not read, by file or by document', async (verdict, code) => {
                const file = await storedFile(verdict, minimalPdf(), 'application/pdf', 'invoice.pdf');
                const documentId = await document(file.id);
                await expect(scanInvoice(ctx, { fileId: file.id })).rejects.toMatchObject({ code });
                await expect(scanInvoice(ctx, { documentId })).rejects.toMatchObject({ code });
                expect(read).not.toHaveBeenCalled();
                expect(mockReadInvoice).not.toHaveBeenCalled();
            },
        );
        // What the scan webhook leaves behind: it moves an infected row to
        // FAILED as well. "The upload has not completed" would send the farmer
        // to upload the same infected file again.
        it('one the webhook quarantined says it was refused, not that it is incomplete', async () => {
            const file = await storedFile('INFECTED', minimalPdf(), 'application/pdf', 'invoice.pdf');
            await db.fileRecord.update({ where: { id: file.id }, data: { status: 'FAILED' } });
            const code = 'FILE_SCAN_REJECTED';
            await expect(scanInvoice(ctx, { fileId: file.id })).rejects.toMatchObject({ code });
            await expect(scanInvoice(ctx, { documentId: await document(file.id) })).rejects.toMatchObject({ code });
            expect(read).not.toHaveBeenCalled();
        });
        it('control: one whose upload really did not finish still says that', async () => {
            const file = await storedFile('PENDING', minimalPdf(), 'application/pdf', 'invoice.pdf');
            await db.fileRecord.update({ where: { id: file.id }, data: { status: 'PENDING' } });
            await expect(scanInvoice(ctx, { fileId: file.id }))
                .rejects.toMatchObject({ code: 'COST_ENTRY_INVOICE_UPLOAD_INCOMPLETE' });
        });
        it('control: a servable one is read, by file and by document', async () => {
            const file = await storedFile('SKIPPED', minimalPdf(), 'application/pdf', 'invoice.pdf');
            await scanInvoice(ctx, { fileId: file.id });
            await scanInvoice(ctx, { documentId: await document(file.id) });
            expect(mockReadInvoice).toHaveBeenCalledTimes(2);
        });
    });

    describe('a file that is kept and only downloaded', () => {
        const keep: Array<[string, () => Promise<unknown>]> = [
            ['evidence', () => uploadEvidenceFile(ctx, pdf(), { title: 'Test' })],
            ['a journal attachment', async () => uploadLogEntryPhoto(ctx, await journalEntry(), pdf())],
            ['a cost invoice', async () => {
                const entry = await db.costEntry.create({
                    data: { tenantId: ctx.tenantId, category: 'FUEL', amount: 1, currency: 'EUR', incurredOn: new Date(), createdByUserId: ctx.userId },
                });
                return uploadCostInvoice(ctx, entry.id, pdf());
            }],
        ];
        it.each(keep)('%s refused as infected is not stored', async (_name, run) => {
            mockVerdicts = ['INFECTED'];
            const outcome = await run().then(() => 'accepted', (e: { code?: string }) => e.code);
            expect({ outcome, written: write.mock.calls.length, rows: (await records()).length })
                .toEqual({ outcome: 'UPLOAD_INFECTED', written: 0, rows: 0 });
        });
        // Nothing opens these, and the download gate holds the file back, so a
        // farmer's record is not lost to a scanner that is down for a minute.
        it.each(keep)('%s is still kept while the scanner is down', async (_name, run) => {
            mockVerdicts = ['PENDING'];
            await run();
            expect((await records()).map((r) => [r.status, r.scanStatus])).toEqual([['STORED', 'PENDING']]);
        });
    });

    describe('the import jobs ask the record again', () => {
        async function spatialPayload(verdict: Verdict): Promise<SpatialImportJobPayload> {
            const f = await storedFile(verdict, geojson(), 'application/json', 'f.geojson', 'spatial');
            return {
                tenantId: ctx.tenantId, initiatedByUserId: ctx.userId, locationId,
                stagingPathKey: f.pathKey, stagingFileRecordId: f.id, filename: 'f.geojson',
            };
        }
        async function archivePayload(verdict: Verdict): Promise<EvidenceImportPayload> {
            const f = await storedFile(verdict, await zip(['a.txt', 'b.txt']), 'application/zip', 'bundle.zip');
            return {
                tenantId: ctx.tenantId, initiatedByUserId: ctx.userId,
                stagingPathKey: f.pathKey, stagingFileRecordId: f.id, retentionUntilIso: null, category: null,
            };
        }
        const stored = (p: { stagingPathKey: string }) =>
            getStorageProvider().head(p.stagingPathKey).then(() => true, () => false);

        it.each([['INFECTED', 'FILE_SCAN_REJECTED'], ['PENDING', 'FILE_SCAN_PENDING']] as const)(
            'a boundary file marked %s after it was queued is not parsed', async (verdict, code) => {
                const p = await spatialPayload(verdict);
                await expect(runLocationSpatialImport(p)).rejects.toMatchObject({ code });
                expect(read).not.toHaveBeenCalled();
                expect(await db.parcel.count({ where: { tenantId: ctx.tenantId } })).toBe(0);
                expect(await stored(p)).toBe(false);
            },
        );
        it.each([['INFECTED', 'FILE_SCAN_REJECTED'], ['PENDING', 'FILE_SCAN_PENDING']] as const)(
            'an archive marked %s after it was queued is not unpacked', async (verdict, code) => {
                const p = await archivePayload(verdict);
                await expect(runEvidenceImport(p)).rejects.toMatchObject({ code });
                expect(read).not.toHaveBeenCalled();
                expect(await db.evidence.count({ where: { tenantId: ctx.tenantId } })).toBe(0);
                expect(await stored(p)).toBe(false);
            },
        );
        it('control: a servable file is parsed and a servable archive is unpacked', async () => {
            await runLocationSpatialImport(await spatialPayload('SKIPPED'));
            expect(await db.parcel.count({ where: { tenantId: ctx.tenantId } })).toBe(1);
            const result = await runEvidenceImport(await archivePayload('CLEAN'));
            expect(result.extracted).toBe(2);
        });
        it('one infected entry is left out of the archive and the rest are kept', async () => {
            const p = await archivePayload('CLEAN');
            mockVerdicts = ['INFECTED', 'CLEAN'];
            const result = await runEvidenceImport(p);
            expect({ extracted: result.extracted, errored: result.errored }).toEqual({ extracted: 1, errored: 1 });
            const kept = (await records()).filter((r) => r.id !== p.stagingFileRecordId);
            expect(kept.map((r) => r.scanStatus)).toEqual(['CLEAN']);
        });
    });
});
