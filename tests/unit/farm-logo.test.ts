/**
 * The farm's own logo (#3634): JPEG or WebP in, a 512² WebP without EXIF out,
 * stored per farm; removal idempotent; a missing logo reads as null (→ 404,
 * the phone's Agrent icon).
 */
const mockScanVerdict = jest.fn();

jest.mock('@/lib/storage', () => ({ getStorageProvider: jest.fn() }));
jest.mock('@/lib/storage/av-scan', () => {
    const actual = jest.requireActual('@/lib/storage/av-scan');
    const widen = (v: unknown) => (typeof v === 'string' ? { status: v } : v);
    return {
        ...actual,
        scanUploadedBuffer: (...args: unknown[]) => mockScanVerdict(...args),
        scanUploadedBufferDetailed: async (...args: unknown[]) => widen(await mockScanVerdict(...args)),
    };
});
const mockEnv: { AV_SCAN_MODE: string } = { AV_SCAN_MODE: 'strict' };
jest.mock('@/env', () => ({
    get env() {
        return mockEnv;
    },
}));

import { PassThrough } from 'node:stream';
import sharp from 'sharp';

import {
    FARM_LOGO_PX,
    FARM_LOGO_UPLOAD_MAX_BYTES,
    farmLogoServeUrl,
    farmLogoStorageKey,
    getFarmLogoObject,
    removeFarmLogo,
    uploadFarmLogo,
} from '@/lib/farm-identity/farm-logo';
import { getStorageProvider } from '@/lib/storage';

const mockGetStorageProvider = getStorageProvider as jest.Mock;

let jpegWithExif: Buffer;
beforeAll(async () => {
    jpegWithExif = await sharp({ create: { width: 800, height: 400, channels: 3, background: '#2c5e3a' } })
        .withExif({ IFD0: { Make: 'TESTCAM', Model: 'GPS-BEARING' } })
        .jpeg()
        .toBuffer();
});

beforeEach(() => {
    mockScanVerdict.mockReset();
    mockScanVerdict.mockResolvedValue('CLEAN');
});

describe('farm logo — keys', () => {
    it('one object per farm, served under the farm', () => {
        expect(farmLogoStorageKey('t1')).toBe('farm-logos/t1.webp');
        expect(farmLogoServeUrl('zlatno-pole')).toBe('/api/t/zlatno-pole/farm-logo');
    });
});

describe('uploadFarmLogo', () => {
    const write = jest.fn();
    beforeEach(() => {
        write.mockReset();
        mockGetStorageProvider.mockReturnValue({ write });
    });

    it('stores a square WebP at the farm key, without the photo’s EXIF', async () => {
        const result = await uploadFarmLogo('t1', 'zlatno-pole', jpegWithExif);
        expect(result).toEqual({ logoUrl: '/api/t/zlatno-pole/farm-logo' });
        expect(write).toHaveBeenCalledTimes(1);
        const [key, bytes, opts] = write.mock.calls[0];
        expect(key).toBe('farm-logos/t1.webp');
        expect(opts.mimeType).toBe('image/webp');
        const meta = await sharp(bytes as Buffer).metadata();
        expect(meta.format).toBe('webp');
        expect(meta.width).toBe(FARM_LOGO_PX);
        expect(meta.height).toBe(FARM_LOGO_PX);
        expect(meta.exif).toBeUndefined();
    });

    it('refuses an empty upload, a PNG, an oversized one and unreadable bytes', async () => {
        await expect(uploadFarmLogo('t1', 's', Buffer.alloc(0))).rejects.toThrow(/empty/i);
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32)]);
        await expect(uploadFarmLogo('t1', 's', png)).rejects.toThrow(/JPEG or WebP/);
        const huge = Buffer.concat([jpegWithExif, Buffer.alloc(FARM_LOGO_UPLOAD_MAX_BYTES)]);
        await expect(uploadFarmLogo('t1', 's', huge)).rejects.toThrow(/too large/i);
        const header = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
        await expect(uploadFarmLogo('t1', 's', header)).rejects.toThrow(/could not be read/i);
        expect(write).not.toHaveBeenCalled();
    });

    it('stores nothing the scanner flags', async () => {
        mockScanVerdict.mockResolvedValue('INFECTED');
        await expect(uploadFarmLogo('t1', 's', jpegWithExif)).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
    });
});

describe('removeFarmLogo / getFarmLogoObject', () => {
    it('removing twice is fine', async () => {
        const del = jest.fn().mockRejectedValueOnce(new Error('gone'));
        mockGetStorageProvider.mockReturnValue({ delete: del });
        await expect(removeFarmLogo('t1')).resolves.toBeUndefined();
        expect(del).toHaveBeenCalledWith('farm-logos/t1.webp');
    });

    it('no logo reads as null; one reads with a size-mtime validator', async () => {
        const head = jest.fn().mockRejectedValueOnce(new Error('missing'));
        const readStream = jest.fn(() => new PassThrough());
        mockGetStorageProvider.mockReturnValue({ head, readStream });
        await expect(getFarmLogoObject('t1')).resolves.toBeNull();
        expect(readStream).not.toHaveBeenCalled();

        head.mockResolvedValueOnce({ sizeBytes: 255, lastModified: new Date(4096) });
        const object = await getFarmLogoObject('t1');
        expect(object?.etag).toBe('"ff-1000"');
        expect(readStream).toHaveBeenCalledWith('farm-logos/t1.webp');
    });
});
