/** `deletePrefix`: one farm's objects, all of them, or an error. */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const ROOT = path.join(os.tmpdir(), `delete-prefix-${process.pid}-${Date.now()}`);
jest.mock('@/env', () => ({
    env: {
        FILE_STORAGE_ROOT: ROOT, UPLOAD_DIR: ROOT, STORAGE_PROVIDER: 'local',
        S3_BUCKET: 'b', S3_REGION: 'eu-west-1',
    },
}));
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
    ...jest.requireActual('@aws-sdk/client-s3'),
    S3Client: jest.fn(() => ({ send: (...a: unknown[]) => mockSend(...a) })),
}));

import { LocalStorageProvider } from '@/lib/storage/local-provider';
import { S3StorageProvider } from '@/lib/storage/s3-provider';

const REFUSED = ['', 'tenants/', 'tenants', 'tenants/a', 'tenants/a/evidence/', 'tenants/../', 'avatars/', '/', 'tenants/a/../b/'];

describe('LocalStorageProvider.deletePrefix', () => {
    const local = new LocalStorageProvider();
    beforeAll(() => fs.mkdir(ROOT, { recursive: true }));
    afterAll(() => fs.rm(ROOT, { recursive: true, force: true }));

    it('removes one farm\'s files at any depth, and not a farm whose id starts the same', async () => {
        await local.write('tenants/farm1/evidence/2026/a.txt', Buffer.from('a'));
        await local.write('tenants/farm1/temp/b.txt', Buffer.from('b'));
        await local.write('tenants/farm12/c.txt', Buffer.from('c'));
        expect(await local.deletePrefix('tenants/farm1/')).toBe(2);
        await expect(local.head('tenants/farm1/temp/b.txt')).rejects.toThrow();
        expect((await local.head('tenants/farm12/c.txt')).sizeBytes).toBe(1);
        expect(await local.deletePrefix('tenants/farm1/')).toBe(0);
    });

    it.each(REFUSED)('refuses %j', async (prefix) => {
        await expect(local.deletePrefix(prefix)).rejects.toThrow(/one farm/);
    });
});

describe('S3StorageProvider.deletePrefix', () => {
    const s3 = new S3StorageProvider();
    const named = (n: number) => mockSend.mock.calls[n]![0].constructor.name;
    beforeEach(() => mockSend.mockReset());

    it('goes on until a listing is empty', async () => {
        mockSend
            .mockResolvedValueOnce({ Contents: [{ Key: 'tenants/f/1' }, { Key: 'tenants/f/2' }] })
            .mockResolvedValueOnce({})
            .mockResolvedValueOnce({ Contents: [{ Key: 'tenants/f/3' }] })
            .mockResolvedValueOnce({})
            .mockResolvedValueOnce({});
        expect(await s3.deletePrefix('tenants/f/')).toBe(3);
        expect(named(0)).toBe('ListObjectsV2Command');
        expect(mockSend.mock.calls[1]![0].input.Delete.Objects).toEqual([{ Key: 'tenants/f/1' }, { Key: 'tenants/f/2' }]);
        expect(mockSend).toHaveBeenCalledTimes(5);
    });

    it('throws on a per-object failure inside a successful answer', async () => {
        mockSend
            .mockResolvedValueOnce({ Contents: [{ Key: 'tenants/f/1' }] })
            .mockResolvedValueOnce({ Errors: [{ Key: 'tenants/f/1', Code: 'AccessDenied' }] });
        await expect(s3.deletePrefix('tenants/f/')).rejects.toThrow(/1 object/);
    });

    it.each(REFUSED)('refuses %j without calling the bucket', async (prefix) => {
        await expect(s3.deletePrefix(prefix)).rejects.toThrow(/one farm/);
        expect(mockSend).not.toHaveBeenCalled();
    });
});
