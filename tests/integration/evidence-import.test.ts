/**
 * Integration tests for evidence-import (Epic 43.3).
 *
 * Proves the end-to-end path: a real ZIP staged to local storage,
 * `runEvidenceImport` called directly, individual Evidence rows
 * created in the DB.
 *
 * BullMQ is bypassed — we exercise `runEvidenceImport` (the worker's
 * inner function) directly so the test runs without a Redis/BullMQ
 * connection. The executor-registry registration is locked by a
 * separate structural assertion.
 */

// Force the local storage provider BEFORE any storage module imports.
// `STORAGE_PROVIDER` defaults to "s3" in env.ts; CI doesn't set
// STORAGE_PROVIDER (or S3_BUCKET) — without this guard the storage
// layer initialises in s3 mode and `getStorageProvider()` throws
// `S3_BUCKET environment variable is required when STORAGE_PROVIDER=s3`.
// Local devs typically have STORAGE_PROVIDER=local in their `.env`
// so the test passes there; CI has no `.env`. Setting it inside the
// test file works in both environments.
process.env.STORAGE_PROVIDER = 'local';

// Load .env.test FIRST so REDIS_URL points at the test redis
// container before any module that lazily reads
// `process.env.REDIS_URL` (the evidence usecase's cache layer)
// initialises.
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({
    path: path.resolve(__dirname, '../../.env.test'),
});

import { Readable } from 'node:stream';
import JSZip from 'jszip';

// Only the storage ceiling is overridden. `env` is a Proxy with no own keys,
// so it is wrapped rather than spread.
const mockStorageLimit: { bytes: number | undefined } = { bytes: undefined };
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get: (target, key) =>
                key === 'TENANT_STORAGE_LIMIT_BYTES' ? mockStorageLimit.bytes : Reflect.get(target, key),
        }),
    };
});

jest.mock('@/lib/images/strip-metadata', () => ({
    // #1812. This suite's fixture bytes are placeholders, not real images, so
    // the real stripper refuses them with `IMAGE_UNREADABLE` — correctly: a
    // buffer that sniffs as an image and cannot be decoded is a corrupt file
    // no viewer could render either. Mocked here because this suite is about a ZIP expanding into Evidence rows,
    // not image processing. The re-encode itself is exercised against
    // sharp-generated images in `tests/unit/strip-image-metadata.test.ts`, and
    // the WIRING is pinned structurally by
    // `tests/guards/uploads-strip-image-metadata.test.ts`.
    stripImageMetadata: async (bytes: Buffer) => ({ bytes, stripped: false }),
    isStrippableImageType: () => false,
}));

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';
import {
    createTenantWithDek,
} from '@/lib/security/tenant-key-manager';
import { registerEncryptionMiddleware } from '@/lib/db/encryption-middleware';
import { prisma } from '@/lib/prisma';
import { getStorageProvider, buildTenantObjectKey } from '@/lib/storage';
import { FileRepository } from '@/app-layer/repositories/FileRepository';
import { runInTenantContext } from '@/lib/db/rls-middleware';
import { runEvidenceImport } from '@/app-layer/jobs/evidence-import';
import { getPermissionsForRole } from '@/lib/permissions';
import { computePermissions } from '@/lib/tenant-context';
import type { RequestContext } from '@/app-layer/types';

import { minimalPdf } from '../helpers/minimal-pdf';

/**
 * A REAL minimal PDF, as of #2035. These entries were
 * `'%PDF-1.5\\nfake'` — a header with a junk body, which pdf-lib loads
 * and then fails on (no catalog), so `stripPdfMetadata` refuses them and
 * the extraction counted them as errors. The fixtures were never PDFs;
 * the type was asserted and the bytes were arbitrary.
 */
const REAL_PDF = minimalPdf().toString('latin1');

const describeFn = DB_AVAILABLE ? describe : describe.skip;

interface BuiltZip {
    buffer: Buffer;
    pathKey: string;
    fileRecordId: string;
}

interface ZipEntry {
    name: string;
    body: string | Buffer;
}

function ctxFor(
    tenantId: string,
    userId: string,
    role: 'ADMIN' | 'EDITOR' | 'READER' = 'ADMIN',
): RequestContext {
    const appPermissions = getPermissionsForRole(role);
    return {
        requestId: `evidence-import-test-${Date.now()}`,
        userId,
        tenantId,
        role,
        // Mirrors `buildJobContext` in the job under test, which switched
        // to `computePermissions(role)` when GRC teardown phase 2 removed
        // the `audits` domain this literal used to read
        // (`canAudit: appPermissions.audits.view`).
        //
        // For the three roles this helper takes, only canAudit differs:
        // audits.view was true for ADMIN/EDITOR/READER alike, whereas
        // computePermissions gives `role === 'AUDITOR' || level >= 4`, so
        // EDITOR and READER now read false. The other four flags are
        // unchanged for all three roles, including the canWrite=false that
        // the READER permission-denied test below depends on. Nothing in
        // the staging path (FileRepository.createPending / markStored)
        // reads canAudit.
        permissions: computePermissions(role),
        appPermissions,
    };
}

/** CSV-like text of at least `size` bytes that does not compress past 100:1. */
function lines(size: number): Buffer {
    const out: string[] = [];
    for (let n = 0, i = 0; n < size; i++) {
        const line = `${i},${(i * 7919) % 100003},поле\n`;
        out.push(line);
        n += line.length;
    }
    return Buffer.from(out.join(''));
}

/**
 * Make every entry whose name matches state a size about 80 times its
 * compressed one, in both headers. That is under the ratio bound, so only a
 * COUNTED inflate can tell what the entry really holds.
 */
function understateSizes(matching: RegExp): (zip: Buffer) => void {
    return (zip) => {
        for (const [sig, sizeAt, nameLenAt, nameAt] of [
            [0x04034b50, 18, 26, 30],
            [0x02014b50, 20, 28, 46],
        ]) {
            for (let i = 0; i + nameAt < zip.length; i++) {
                if (zip.readUInt32LE(i) !== sig) continue;
                const name = zip.toString('utf8', i + nameAt, i + nameAt + zip.readUInt16LE(i + nameLenAt));
                if (matching.test(name)) {
                    zip.writeUInt32LE(zip.readUInt32LE(i + sizeAt) * 80, i + sizeAt + 4);
                }
            }
        }
    };
}

async function stageZip(
    tenantId: string,
    userId: string,
    entries: ZipEntry[],
    fileNamePrefix = 'evidence-import-test',
    tamper: (zip: Buffer) => void = () => undefined,
): Promise<BuiltZip> {
    const zip = new JSZip();
    for (const e of entries) {
        zip.file(e.name, e.body);
    }
    const buffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
    });
    tamper(buffer);

    const storage = getStorageProvider();
    const pathKey = buildTenantObjectKey(
        tenantId,
        'temp',
        `${fileNamePrefix}-${Date.now()}.zip`,
    );
    const writeResult = await storage.write(
        pathKey,
        Readable.from(buffer),
        { mimeType: 'application/zip' },
    );

    // Register a FileRecord for the staged ZIP — mirrors what the HTTP
    // layer does so the worker's cleanup path runs correctly.
    const ctx = ctxFor(tenantId, userId);
    const fileRecord = await runInTenantContext(ctx, async (db) => {
        const fr = await FileRepository.createPending(db, ctx, {
            pathKey,
            originalName: `${fileNamePrefix}.zip`,
            mimeType: 'application/zip',
            sizeBytes: writeResult.sizeBytes,
            sha256: writeResult.sha256,
            domain: 'temp',
        });
        await FileRepository.markStored(db, ctx, fr.id, 'SKIPPED');
        return fr;
    });

    return { buffer, pathKey, fileRecordId: fileRecord.id };
}

// Generous per-test timeout — staging + extraction touches storage,
// prisma, and the evidence cache for every entry, which adds up fast
// when a happy-path archive carries 3+ files.
jest.setTimeout(30_000);

describeFn('evidence-import — integration', () => {
    let testPrisma: PrismaClient;
    let tenantA: string;
    let tenantB: string;
    let adminUserId: string;
    let readerUserId: string;
    let foreignUserId: string;
    const slugs: string[] = [];
    const emails: string[] = [];

    beforeAll(async () => {
        testPrisma = prismaTestClient();
        await testPrisma.$connect();
        registerEncryptionMiddleware(prisma);

        const suffix = `eimport-${Date.now()}`;
        const aSlug = `${suffix}-a`;
        const bSlug = `${suffix}-b`;
        slugs.push(aSlug, bSlug);
        const a = await createTenantWithDek({ name: 'A', slug: aSlug });
        const b = await createTenantWithDek({ name: 'B', slug: bSlug });
        tenantA = a.id;
        tenantB = b.id;

        const adminEmail = `${suffix}-admin@example.com`;
        const readerEmail = `${suffix}-reader@example.com`;
        const foreignEmail = `${suffix}-foreign@example.com`;
        emails.push(adminEmail, readerEmail, foreignEmail);

        const admin = await testPrisma.user.create({
            data: { email: adminEmail, name: 'Admin' },
        });
        const reader = await testPrisma.user.create({
            data: { email: readerEmail, name: 'Reader' },
        });
        const foreign = await testPrisma.user.create({
            data: { email: foreignEmail, name: 'Foreign' },
        });
        adminUserId = admin.id;
        readerUserId = reader.id;
        foreignUserId = foreign.id;

        await testPrisma.tenantMembership.createMany({
            data: [
                {
                    userId: adminUserId,
                    tenantId: tenantA,
                    role: 'ADMIN',
                    status: 'ACTIVE',
                },
                {
                    userId: readerUserId,
                    tenantId: tenantA,
                    role: 'READER',
                    status: 'ACTIVE',
                },
                // foreignUserId — NO membership in tenantA on purpose
                {
                    userId: foreignUserId,
                    tenantId: tenantB,
                    role: 'ADMIN',
                    status: 'ACTIVE',
                },
            ],
        });
    });

    afterAll(async () => {
        try {
            await testPrisma.evidence.deleteMany({
                where: { tenantId: { in: [tenantA, tenantB] } },
            });
            await testPrisma.fileRecord.deleteMany({
                where: { tenantId: { in: [tenantA, tenantB] } },
            });
            await testPrisma.tenantMembership.deleteMany({
                where: { tenantId: { in: [tenantA, tenantB] } },
            });
            await testPrisma.tenant.deleteMany({
                where: { slug: { in: slugs } },
            });
            await testPrisma.user.deleteMany({
                where: { email: { in: emails } },
            });
        } catch {
            /* best effort */
        }
        await testPrisma.$disconnect();
    });

    test('happy path: ZIP with 3 evidence files expands into 3 Evidence rows', async () => {
        const staged = await stageZip(tenantA, adminUserId, [
            { name: 'q4-soc2-report.pdf', body: REAL_PDF },
            { name: 'access-review.csv', body: 'user,role\nalice,admin' },
            {
                name: 'screenshot.png',
                body: Buffer.from([
                    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
                ]),
            },
        ]);

        const result = await runEvidenceImport({
            tenantId: tenantA,
            initiatedByUserId: adminUserId,
            stagingPathKey: staged.pathKey,
            stagingFileRecordId: staged.fileRecordId,
        });

        expect(result.totalEntries).toBe(3);
        expect(result.extracted).toBe(3);
        expect(result.skipped).toBe(0);
        expect(result.errored).toBe(0);
        expect(result.evidenceIds).toHaveLength(3);

        const rows = await testPrisma.evidence.findMany({
            where: { tenantId: tenantA, id: { in: result.evidenceIds } },
            select: { tenantId: true, fileName: true, type: true },
        });
        expect(rows.map((r) => r.fileName).sort()).toEqual([
            'access-review.csv',
            'q4-soc2-report.pdf',
            'screenshot.png',
        ]);
        for (const row of rows) {
            expect(row.tenantId).toBe(tenantA);
            expect(row.type).toBe('FILE');
        }

        // Staging FileRecord cleaned up — either hard-deleted (no
        // soft-delete middleware) or soft-deleted (`deletedAt` set
        // by an intercept middleware in tests). Either is correct;
        // what matters is no live file row lingers under that id.
        const lingering = await testPrisma.fileRecord.findUnique({
            where: { id: staged.fileRecordId },
        });
        if (lingering) {
            expect(lingering.deletedAt).not.toBeNull();
        }
    });

    test('rejects path-traversal entries silently and continues with safe ones', async () => {
        // JSZip normalises some traversal forms in its central
        // directory (e.g. strips leading "../"), so the security
        // guarantee we verify here is *behavioural*, not "what reason
        // string surfaced": the safe entry must land, the malicious
        // entry must NOT result in a `passwd` evidence row, period.
        // The exact rejection path (unsafe-path vs extension-not-allowed
        // for the basename `passwd` with no extension) is exercised
        // directly by `evidence-import-safety.test.ts`.
        const staged = await stageZip(tenantA, adminUserId, [
            { name: 'safe.pdf', body: REAL_PDF },
            { name: '../etc/passwd', body: 'should never land' },
        ]);

        const result = await runEvidenceImport({
            tenantId: tenantA,
            initiatedByUserId: adminUserId,
            stagingPathKey: staged.pathKey,
            stagingFileRecordId: staged.fileRecordId,
        });

        expect(result.extracted).toBe(1);
        expect(result.skipped).toBe(1);
        const escapeRow = await testPrisma.evidence.findFirst({
            where: { tenantId: tenantA, fileName: 'passwd' },
        });
        expect(escapeRow).toBeNull();
    });

    test('skips non-allowed extensions but extracts the rest', async () => {
        const staged = await stageZip(tenantA, adminUserId, [
            { name: 'good.pdf', body: REAL_PDF },
            { name: 'evil.exe', body: 'MZ\x00\x00' },
            { name: 'random.bin', body: 'binary' },
        ]);

        const result = await runEvidenceImport({
            tenantId: tenantA,
            initiatedByUserId: adminUserId,
            stagingPathKey: staged.pathKey,
            stagingFileRecordId: staged.fileRecordId,
        });

        expect(result.extracted).toBe(1);
        expect(result.skipped).toBe(2);
        expect(
            result.skipReasons.every(
                (s) => s.reason === 'extension-not-allowed',
            ),
        ).toBe(true);
    });

    test.each([
        ['states its real size', undefined],
        ['states a size far below its real one', understateSizes(/^big/)],
    ])('an entry over the single-file limit that %s is skipped, and its siblings import', async (_n, tamper) => {
        const staged = await stageZip(tenantA, adminUserId, [
            // Compressible, but not past the 100:1 ratio when honestly stated.
            { name: 'big.csv', body: tamper ? Buffer.alloc(12 * 1024 * 1024, 0x20) : lines(12 * 1024 * 1024) },
            { name: 'after.csv', body: `sibling,${Date.now()},${Math.random()}` },
        ], 'evidence-import-big', tamper);

        const result = await runEvidenceImport({
            tenantId: tenantA,
            initiatedByUserId: adminUserId,
            stagingPathKey: staged.pathKey,
            stagingFileRecordId: staged.fileRecordId,
        });

        expect(result.skipReasons).toEqual([{ path: 'big.csv', reason: 'too-large' }]);
        expect(result.errored).toBe(0);
        expect(result.extracted).toBe(1);
    });

    test('bytes read from abandoned entries count toward the archive total, which stops the archive', async () => {
        const bytes = Buffer.alloc(11 * 1024 * 1024, 0x20);
        const staged = await stageZip(tenantA, adminUserId, [
            ...Array.from({ length: 60 }, (_, i) => ({ name: `big-${i}.csv`, body: bytes })),
            { name: 'after.csv', body: 'never,reached' },
        ], 'evidence-import-many', understateSizes(/^big/));

        const result = await runEvidenceImport({
            tenantId: tenantA,
            initiatedByUserId: adminUserId,
            stagingPathKey: staged.pathKey,
            stagingFileRecordId: staged.fileRecordId,
        });

        expect(result.extracted).toBe(0);
        // 500 MB of total over 10 MB each: about fifty are read, then it stops.
        const read = result.skipReasons.filter((s) => s.reason === 'too-large').length;
        expect(read).toBeGreaterThanOrEqual(45);
        expect(read).toBeLessThanOrEqual(50);
        expect(result.errored).toBe(1);
        expect(result.skipped).toBe(60);
    }, 90_000);

    test('a refused archive leaves neither its staged bytes nor its row behind', async () => {
        const staged = await stageZip(tenantA, readerUserId, [{ name: 'a.pdf', body: REAL_PDF }]);
        // The control: both are really there before the job runs.
        await expect(getStorageProvider().head(staged.pathKey)).resolves.toBeDefined();
        await expect(runEvidenceImport({
            tenantId: tenantA,
            initiatedByUserId: readerUserId,
            stagingPathKey: staged.pathKey,
            stagingFileRecordId: staged.fileRecordId,
        })).rejects.toThrow();
        await expect(getStorageProvider().head(staged.pathKey)).rejects.toThrow();
        expect(await testPrisma.fileRecord.count({ where: { id: staged.fileRecordId, deletedAt: null } })).toBe(0);
        // And it stops counting against the farm's storage.
        expect(await testPrisma.fileRecord.count({
            where: { id: staged.fileRecordId, status: { notIn: ['DELETED', 'FAILED'] } },
        })).toBe(0);
    });

    test('honours a custom role that switched evidence uploads off', async () => {
        const off = getPermissionsForRole('EDITOR');
        const role = await testPrisma.tenantCustomRole.create({
            data: {
                tenantId: tenantA,
                name: `No evidence ${Date.now()}`,
                baseRole: 'EDITOR',
                permissionsJson: { ...off, evidence: { ...off.evidence, upload: false } },
            },
        });
        const user = await testPrisma.user.create({
            data: { email: `eimport-custom-${Date.now()}@example.com`, name: 'Custom' },
        });
        emails.push(user.email);
        await testPrisma.tenantMembership.create({
            data: { userId: user.id, tenantId: tenantA, role: 'EDITOR', status: 'ACTIVE', customRoleId: role.id },
        });
        const staged = await stageZip(tenantA, user.id, [{ name: 'a.pdf', body: REAL_PDF }]);
        const run = () =>
            runEvidenceImport({
                tenantId: tenantA,
                initiatedByUserId: user.id,
                stagingPathKey: staged.pathKey,
                stagingFileRecordId: staged.fileRecordId,
            });
        await expect(run()).rejects.toThrow(/lacks evidence\.upload permission/);
    });

    test('stops when the farm is full, and names every file it did not import', async () => {
        const staged = await stageZip(tenantB, foreignUserId, [
            { name: '1.txt', body: lines(2_000) },
            { name: '2.txt', body: lines(60_000) },
            { name: '3.txt', body: lines(2_100) },
        ]);
        const zipBytes = staged.buffer.length;
        const { _sum } = await testPrisma.fileRecord.aggregate({
            where: { tenantId: tenantB }, _sum: { sizeBytes: true },
        });
        // Room for the first file and not for the second.
        mockStorageLimit.bytes = (_sum.sizeBytes ?? zipBytes) + 10_000;
        try {
            const result = await runEvidenceImport({
                tenantId: tenantB,
                initiatedByUserId: foreignUserId,
                stagingPathKey: staged.pathKey,
                stagingFileRecordId: staged.fileRecordId,
            });
            expect(result).toMatchObject({ extracted: 1, skipped: 2, errored: 0 });
            expect(result.skipReasons).toEqual([
                { path: '2.txt', reason: 'storage-full' },
                { path: '3.txt', reason: 'storage-full' },
            ]);
        } finally {
            mockStorageLimit.bytes = undefined;
        }
    });

    test('throws on permission denied (READER user)', async () => {
        const staged = await stageZip(tenantA, readerUserId, [
            { name: 'a.pdf', body: REAL_PDF },
        ]);

        await expect(
            runEvidenceImport({
                tenantId: tenantA,
                initiatedByUserId: readerUserId,
                stagingPathKey: staged.pathKey,
                stagingFileRecordId: staged.fileRecordId,
            }),
        ).rejects.toThrow(/lacks evidence\.upload permission/);
    });

    test('throws on user with no active membership in the target tenant', async () => {
        const staged = await stageZip(tenantA, adminUserId, [
            { name: 'a.pdf', body: REAL_PDF },
        ]);

        await expect(
            runEvidenceImport({
                tenantId: tenantA,
                initiatedByUserId: foreignUserId,
                stagingPathKey: staged.pathKey,
                stagingFileRecordId: staged.fileRecordId,
            }),
        ).rejects.toThrow(/not an active member/);
    });

    test('macOS metadata entries are silently dropped (no skip noise)', async () => {
        const staged = await stageZip(tenantA, adminUserId, [
            { name: 'real.pdf', body: REAL_PDF },
            { name: '__MACOSX/._real.pdf', body: 'mac fork' },
            { name: '.DS_Store', body: 'mac metadata' },
        ]);

        const result = await runEvidenceImport({
            tenantId: tenantA,
            initiatedByUserId: adminUserId,
            stagingPathKey: staged.pathKey,
            stagingFileRecordId: staged.fileRecordId,
        });

        // Only `real.pdf` should count — the macOS forks aren't even
        // surfaced as skips; they're filtered before the safety pass.
        expect(result.totalEntries).toBe(1);
        expect(result.extracted).toBe(1);
        expect(result.skipped).toBe(0);
    });
});
