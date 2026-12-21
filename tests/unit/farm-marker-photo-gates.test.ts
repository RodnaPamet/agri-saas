/**
 * A map marker's photo (#3661): attached through the record-backed pipeline
 * only to a marker that exists, and served only through the AV egress gate —
 * INFECTED refused, the scan verdict deferred to `isDownloadAllowed`, the
 * tenant key checked on the RESOLVED path. `isDownloadAllowed` is not mocked:
 * it is the subject, the `farm-document-gates` reason.
 */
const readStream = jest.fn(() => ({ on: jest.fn(), destroy: jest.fn() }));
const assertTenantKeyMock = jest.fn();
jest.mock('@/lib/storage', () => ({
    getStorageProvider: () => ({ readStream }),
    assertTenantKey: (...args: unknown[]) => assertTenantKeyMock(...args),
}));

const ingestMock = jest.fn();
jest.mock('@/lib/upload/ingest', () => ({
    ingestUploadedFile: (...args: unknown[]) => ingestMock(...args),
}));

const db = {
    farmMarker: { findFirst: jest.fn(), update: jest.fn() },
};
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: (_ctx: unknown, fn: (d: unknown) => unknown) => fn(db),
}));

const getByIdForTenant = jest.fn();
const markStored = jest.fn();
const createPending = jest.fn();
jest.mock('@/app-layer/repositories/FileRepository', () => ({
    FileRepository: {
        getByIdForTenant: (...a: unknown[]) => getByIdForTenant(...a),
        markStored: (...a: unknown[]) => markStored(...a),
        createPending: (...a: unknown[]) => createPending(...a),
    },
}));
jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn() }));

import { isDownloadAllowed } from '@/lib/storage/av-scan';
import { attachFarmMarkerPhoto, downloadFarmMarkerPhoto } from '@/app-layer/usecases/farm-markers';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('EDITOR', { tenantId: 'tenant-1' });
const PATH = 'tenants/tenant-1/general/2026/12/0f0f9ee8-aaaa-bbbb-cccc-0123456789ab.jpg';

function storedPhoto(over: Record<string, unknown> = {}) {
    return { id: 'file-1', status: 'STORED', scanStatus: 'CLEAN', pathKey: PATH, mimeType: 'image/jpeg', sizeBytes: 2048, ...over };
}

function markerRow(over: Record<string, unknown> = {}) {
    return {
        id: 'mk-1', lat: 42.5, lon: 25.1, note: '', photoFileRecordId: 'file-1', createdByUserId: 'u1',
        createdAt: new Date('2026-12-21T00:00:00Z'), updatedAt: new Date('2026-12-21T00:00:00Z'), ...over,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    readStream.mockReturnValue({ on: jest.fn(), destroy: jest.fn() } as never);
});

describe('downloadFarmMarkerPhoto — the AV egress gate', () => {
    it('serves a CLEAN stored photo, checking the tenant key on the resolved path', async () => {
        db.farmMarker.findFirst.mockResolvedValue({ photoFileRecordId: 'file-1' });
        getByIdForTenant.mockResolvedValue(storedPhoto());
        const out = await downloadFarmMarkerPhoto(ctx, 'mk-1');
        expect(out.contentType).toBe('image/jpeg');
        expect(assertTenantKeyMock).toHaveBeenCalledWith(PATH, 'tenant-1');
        expect(readStream).toHaveBeenCalledWith(PATH);
    });

    it('refuses an INFECTED photo and never opens a stream', async () => {
        db.farmMarker.findFirst.mockResolvedValue({ photoFileRecordId: 'file-1' });
        getByIdForTenant.mockResolvedValue(storedPhoto({ scanStatus: 'INFECTED' }));
        await expect(downloadFarmMarkerPhoto(ctx, 'mk-1')).rejects.toMatchObject({ code: 'FILE_SCAN_REJECTED' });
        expect(readStream).not.toHaveBeenCalled();
    });

    it.each(['PENDING', 'CLEAN', 'SKIPPED'] as const)('defers to isDownloadAllowed for %s', async (scanStatus) => {
        db.farmMarker.findFirst.mockResolvedValue({ photoFileRecordId: 'file-1' });
        getByIdForTenant.mockResolvedValue(storedPhoto({ scanStatus }));
        if (isDownloadAllowed(scanStatus)) {
            await expect(downloadFarmMarkerPhoto(ctx, 'mk-1')).resolves.toBeTruthy();
            expect(readStream).toHaveBeenCalled();
        } else {
            await expect(downloadFarmMarkerPhoto(ctx, 'mk-1')).rejects.toMatchObject({ code: 'FILE_SCAN_PENDING' });
            expect(readStream).not.toHaveBeenCalled();
        }
    });

    it('answers not-found for a marker with no photo, or a record not stored', async () => {
        db.farmMarker.findFirst.mockResolvedValue({ photoFileRecordId: null });
        await expect(downloadFarmMarkerPhoto(ctx, 'mk-1')).rejects.toMatchObject({ code: 'MARKER_PHOTO_NOT_FOUND' });
        db.farmMarker.findFirst.mockResolvedValue({ photoFileRecordId: 'file-1' });
        getByIdForTenant.mockResolvedValue(storedPhoto({ status: 'PENDING' }));
        await expect(downloadFarmMarkerPhoto(ctx, 'mk-1')).rejects.toMatchObject({ code: 'MARKER_PHOTO_NOT_FOUND' });
        expect(readStream).not.toHaveBeenCalled();
    });
});

describe('attachFarmMarkerPhoto', () => {
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'p.jpg', { type: 'image/jpeg' });

    it('writes no bytes for a marker that does not exist', async () => {
        db.farmMarker.findFirst.mockResolvedValue(null);
        await expect(attachFarmMarkerPhoto(ctx, 'nope', file)).rejects.toMatchObject({ code: 'MARKER_NOT_FOUND' });
        expect(ingestMock).not.toHaveBeenCalled();
    });

    it('stores through the pipeline, records the scan verdict, and links the photo', async () => {
        db.farmMarker.findFirst.mockResolvedValue({ id: 'mk-1' });
        ingestMock.mockResolvedValue({
            pathKey: PATH, originalName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 3, sha256: 'x',
            storageProvider: 'local', bucket: null, domain: 'general', scanStatus: 'CLEAN', buffer: Buffer.alloc(3),
        });
        createPending.mockResolvedValue({ id: 'file-9' });
        db.farmMarker.update.mockResolvedValue(markerRow({ photoFileRecordId: 'file-9' }));

        const view = await attachFarmMarkerPhoto(ctx, 'mk-1', file);

        expect(ingestMock).toHaveBeenCalledWith('tenant-1', file, expect.objectContaining({ domain: 'general', maxImageDimension: 1600 }));
        // The verdict passed on exactly as the pipeline returned it — no default.
        expect(markStored).toHaveBeenCalledWith(db, ctx, 'file-9', 'CLEAN');
        expect(db.farmMarker.update).toHaveBeenCalledWith({ where: { id: 'mk-1' }, data: { photoFileRecordId: 'file-9' } });
        expect(view.hasPhoto).toBe(true);
    });

    it('narrows the shared allowlist to photographs', async () => {
        db.farmMarker.findFirst.mockResolvedValue({ id: 'mk-1' });
        ingestMock.mockRejectedValue(new Error('stop after options'));
        await expect(attachFarmMarkerPhoto(ctx, 'mk-1', file)).rejects.toThrow();
        const { extraCheck } = ingestMock.mock.calls[0][2];
        expect(extraCheck({ mimeType: 'image/png' })).toBeNull();
        expect(extraCheck({ mimeType: 'application/pdf' })).toMatchObject({ reason: 'marker_photo' });
    });
});
