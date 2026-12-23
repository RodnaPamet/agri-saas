/* eslint-disable @typescript-eslint/no-explicit-any -- test-mock pattern. */
/**
 * SP-3 — SharePoint → evidence import + delta sync. The Graph client,
 * uploadEvidenceFile, and the DB are mocked; this locks the import loop
 * (download → upload → mapping upsert), the cap, per-item error isolation, and
 * the delta-sync change/delete handling.
 */
const mockUpload = jest.fn();
const mockGetClient = jest.fn();
const mockDb = {
    integrationSyncMapping: { upsert: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    integrationConnection: { findFirst: jest.fn(), update: jest.fn() },
};
jest.mock('@/lib/db-context', () => ({
    __esModule: true,
    runInTenantContext: (_ctx: any, fn: (db: any) => any) => fn(mockDb),
}));
jest.mock('@/app-layer/usecases/evidence', () => ({
    __esModule: true,
    uploadEvidenceFile: (...a: unknown[]) => mockUpload(...a),
}));
jest.mock('@/app-layer/integrations/providers/sharepoint/service', () => ({
    __esModule: true,
    getSharePointClient: (...a: unknown[]) => mockGetClient(...a),
}));
jest.mock('@/lib/observability/edge-logger', () => ({
    __esModule: true,
    edgeLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { codedBadRequest, codedClientError, codedForbidden, ServerBusyError } from '@/lib/errors/types';
import { GraphStatusError } from '@/app-layer/integrations/providers/sharepoint/client';
import { importSharePointItems, runSharePointDeltaSync, SP_IMPORT_MAX_BYTES, SP_IMPORT_MAX_ITEMS } from '@/app-layer/integrations/providers/sharepoint/import';

const ctx = { tenantId: 't1', userId: 'u1', permissions: { canWrite: true } } as any;

function fakeClient(over: any = {}) {
    return {
        assertDriveAllowed: jest.fn(async (_driveId: string) => undefined),
        getItem: jest.fn(async (_d: string, itemId: string) => ({
            id: itemId,
            name: `${itemId}.pdf`,
            file: { mimeType: 'application/pdf' },
            eTag: `etag-${itemId}`,
            webUrl: `https://sp/${itemId}`,
            lastModifiedDateTime: '2026-01-01T00:00:00Z',
        })),
        downloadItemContent: jest.fn(async () => new ArrayBuffer(8)),
        getDelta: jest.fn(async () => ({ items: [], deltaToken: 'TK' })),
        ...over,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    mockUpload.mockResolvedValue({ id: 'ev-new' });
    mockDb.integrationSyncMapping.upsert.mockResolvedValue({});
    mockDb.integrationConnection.findFirst.mockResolvedValue({ configJson: {} });
    mockDb.integrationConnection.update.mockResolvedValue({});
});

describe('importSharePointItems', () => {
    it('downloads, uploads, and maps each item', async () => {
        mockGetClient.mockResolvedValue(fakeClient());
        const r = await importSharePointItems(ctx, {
            connectionId: 'c1',
            items: [{ driveId: 'd1', itemId: 'a' }, { driveId: 'd1', itemId: 'b' }],
        });
        expect(r.imported).toBe(2);
        expect(r.failed).toBe(0);
        expect(mockUpload).toHaveBeenCalledTimes(2);
        expect(mockDb.integrationSyncMapping.upsert).toHaveBeenCalledTimes(2);
        // mapping carries the SharePoint webUrl as sourceUrl
        const upsertArg = mockDb.integrationSyncMapping.upsert.mock.calls[0][0];
        expect(upsertArg.create.sourceUrl).toBe('https://sp/a');
        expect(upsertArg.create.remoteEntityId).toBe('d1:a');
    });

    it('isolates per-item failures', async () => {
        const client = fakeClient();
        client.downloadItemContent.mockRejectedValueOnce(new Error('graph 500'));
        mockGetClient.mockResolvedValue(client);
        const r = await importSharePointItems(ctx, {
            connectionId: 'c1',
            items: [{ driveId: 'd1', itemId: 'a' }, { driveId: 'd1', itemId: 'b' }],
        });
        expect(r.imported).toBe(1);
        expect(r.failed).toBe(1);
        expect(r.errors[0].itemId).toBe('a');
    });

    it('refuses a library outside the approved sites before reading anything in it', async () => {
        const client = fakeClient({
            assertDriveAllowed: jest.fn(async () => {
                throw codedForbidden('SHAREPOINT_DRIVE_NOT_ALLOWED', 'no');
            }),
        });
        mockGetClient.mockResolvedValue(client);
        const r = await importSharePointItems(ctx, { connectionId: 'c1', items: [{ driveId: 'x', itemId: 'a' }] });
        expect(r).toMatchObject({ imported: 0, failed: 1 });
        expect(client.getItem).not.toHaveBeenCalled();
        expect(client.downloadItemContent).not.toHaveBeenCalled();
    });

    it('refuses an oversized item without downloading it, and passes the limit on otherwise', async () => {
        const client = fakeClient();
        client.getItem.mockResolvedValueOnce({ id: 'big', name: 'big.pdf', size: SP_IMPORT_MAX_BYTES + 1 } as any);
        mockGetClient.mockResolvedValue(client);
        const r = await importSharePointItems(ctx, {
            connectionId: 'c1',
            items: [{ driveId: 'd1', itemId: 'big' }, { driveId: 'd1', itemId: 'ok' }],
        });
        expect(r).toMatchObject({ imported: 1, failed: 1 });
        expect(client.downloadItemContent.mock.calls).toEqual([['d1', 'ok', SP_IMPORT_MAX_BYTES]]);
    });

    it('refuses an oversized batch as the caller\'s 400, before touching SharePoint', async () => {
        mockGetClient.mockClear();
        const items = Array.from({ length: SP_IMPORT_MAX_ITEMS + 1 }, (_, i) => ({ driveId: 'd1', itemId: String(i) }));
        await expect(importSharePointItems(ctx, { connectionId: 'c1', items })).rejects.toMatchObject({
            status: 400,
            code: 'SHAREPOINT_TOO_MANY_ITEMS',
            params: { limit: SP_IMPORT_MAX_ITEMS },
        });
        expect(mockGetClient).not.toHaveBeenCalled();

        // The control: a full batch is not over the limit.
        mockGetClient.mockResolvedValue(fakeClient());
        const full = await importSharePointItems(ctx, { connectionId: 'c1', items: items.slice(1) });
        expect(full.imported + full.failed).toBe(SP_IMPORT_MAX_ITEMS);
    });

    it('no-ops on an empty selection', async () => {
        const r = await importSharePointItems(ctx, { connectionId: 'c1', items: [] });
        expect(r).toEqual({ imported: 0, failed: 0, evidenceIds: [], errors: [] });
    });
});

describe('runSharePointDeltaSync', () => {
    it('skips a library that is no longer approved and still syncs the rest', async () => {
        mockDb.integrationSyncMapping.findMany.mockResolvedValue([
            { id: 'm1', remoteEntityId: 'gone:a', remoteDataJson: {}, localEntityId: 'ev1' },
            { id: 'm2', remoteEntityId: 'd1:b', remoteDataJson: {}, localEntityId: 'ev2' },
        ]);
        const client = fakeClient({
            assertDriveAllowed: jest.fn(async (d: string) => {
                if (d === 'gone') throw codedForbidden('SHAREPOINT_DRIVE_NOT_ALLOWED', 'no');
            }),
        });
        mockGetClient.mockResolvedValue(client);
        expect((await runSharePointDeltaSync(ctx, 'c1')).drivesSynced).toBe(1);
        expect(client.getDelta.mock.calls.map((c: unknown[]) => c[0])).toEqual(['d1']);
    });

    it('re-imports changed files (eTag differs) and marks deleted ones stale', async () => {
        mockDb.integrationSyncMapping.findMany.mockResolvedValue([
            { id: 'm1', remoteEntityId: 'd1:a', remoteDataJson: { eTag: 'old' }, localEntityId: 'ev1' },
            { id: 'm2', remoteEntityId: 'd1:b', remoteDataJson: { eTag: 'same' }, localEntityId: 'ev2' },
            { id: 'm3', remoteEntityId: 'd1:c', remoteDataJson: { eTag: 'x' }, localEntityId: 'ev3' },
        ]);
        const client = fakeClient({
            getDelta: jest.fn(async () => ({
                items: [
                    { id: 'a', eTag: 'NEW', file: { mimeType: 'application/pdf' }, name: 'a.pdf' }, // changed
                    { id: 'b', eTag: 'same' }, // unchanged
                    { id: 'c', deleted: { state: 'deleted' } }, // deleted
                ],
                deltaToken: 'TK2',
            })),
        });
        mockGetClient.mockResolvedValue(client);

        const r = await runSharePointDeltaSync(ctx, 'c1');
        expect(r.drivesSynced).toBe(1);
        expect(r.reimported).toBe(1); // only 'a'
        expect(r.staled).toBe(1); // only 'c'
        // 'c' marked STALE
        expect(mockDb.integrationSyncMapping.update).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: 'm3' }, data: expect.objectContaining({ syncStatus: 'STALE' }) }),
        );
        // new delta token persisted
        expect(mockDb.integrationConnection.update).toHaveBeenCalled();
    });

    describe('a changed file that could not be imported', () => {
        const savedToken = () =>
            mockDb.integrationConnection.update.mock.calls[0][0].data.configJson.deltaTokens.d1;
        beforeEach(() => {
            mockDb.integrationConnection.findFirst.mockResolvedValue({ configJson: { deltaTokens: { d1: 'OLD' } } });
            mockDb.integrationSyncMapping.findMany.mockResolvedValue([
                { id: 'm1', remoteEntityId: 'd1:a', remoteDataJson: { cTag: 'old' }, localEntityId: 'ev1' },
            ]);
            mockGetClient.mockResolvedValue(fakeClient({
                getDelta: jest.fn(async () => ({ items: [{ id: 'a', cTag: 'new' }], deltaToken: 'NEXT' })),
            }));
        });

        it.each([
            ['a busy server', new ServerBusyError('busy', 15)],
            ['a lost connection', new TypeError('fetch failed')],
            ['a throttled Graph', new GraphStatusError('x', 429)],
            ['a full farm', codedClientError(413, 'STORAGE_QUOTA_EXCEEDED', 'full')],
        ])('is asked for again after %s', async (_n, err) => {
            mockUpload.mockRejectedValue(err);
            await runSharePointDeltaSync(ctx, 'c1');
            expect(savedToken()).toBe('OLD');
        });

        it.each([
            ['a file type we refuse', codedBadRequest('FILE_TYPE_NOT_ALLOWED', 'no')],
            ['a file Graph will not give us', new GraphStatusError('x', 404)],
        ])('is not asked for again after %s', async (_n, err) => {
            mockUpload.mockRejectedValue(err);
            await runSharePointDeltaSync(ctx, 'c1');
            expect(savedToken()).toBe('NEXT');
        });
    });

    it('starts over when Graph says the stored token is too old', async () => {
        mockDb.integrationConnection.findFirst.mockResolvedValue({ configJson: { deltaTokens: { d1: 'EXPIRED' } } });
        mockDb.integrationSyncMapping.findMany.mockResolvedValue([
            { id: 'm1', remoteEntityId: 'd1:a', remoteDataJson: { cTag: 'same' }, localEntityId: 'ev1' },
        ]);
        const getDelta = jest.fn(async (_d: string, token?: string) => {
            if (token) throw new GraphStatusError('x', 410);
            return { items: [{ id: 'a', cTag: 'same' }], deltaToken: 'FRESH' };
        });
        mockGetClient.mockResolvedValue(fakeClient({ getDelta }));
        expect((await runSharePointDeltaSync(ctx, 'c1')).reimported).toBe(0);
        expect(mockDb.integrationConnection.update.mock.calls[0][0].data.configJson.deltaTokens.d1).toBe('FRESH');
    });

    it('uses cTag (content tag) — a metadata-only eTag bump does NOT re-import', async () => {
        mockDb.integrationSyncMapping.findMany.mockResolvedValue([
            { id: 'm1', remoteEntityId: 'd1:a', remoteDataJson: { cTag: 'C1', eTag: 'E1' }, localEntityId: 'ev1' },
            { id: 'm2', remoteEntityId: 'd1:b', remoteDataJson: { cTag: 'C1', eTag: 'E1' }, localEntityId: 'ev2' },
        ]);
        const client = fakeClient({
            getDelta: jest.fn(async () => ({
                items: [
                    { id: 'a', cTag: 'C1', eTag: 'E2', file: { mimeType: 'application/pdf' }, name: 'a.pdf' }, // metadata touch only
                    { id: 'b', cTag: 'C2', eTag: 'E2', file: { mimeType: 'application/pdf' }, name: 'b.pdf' }, // content changed
                ],
                deltaToken: 'TK',
            })),
        });
        mockGetClient.mockResolvedValue(client);
        const r = await runSharePointDeltaSync(ctx, 'c1');
        expect(r.reimported).toBe(1); // only 'b' (cTag changed); 'a' (eTag-only) skipped
    });
});
