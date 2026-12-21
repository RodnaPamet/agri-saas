/**
 * One orthophoto tile out of several years — agrent-ios #845. Synthetic
 * images only.
 */
import sharp from 'sharp';
import { ORTHO_GROUND_RGB, OrthoMosaic } from '@/lib/geo/ortho-mosaic';

type Rgb = readonly [number, number, number];
const RED: Rgb = [200, 40, 40];
const GREEN: Rgb = [40, 160, 40];
const WHITE: Rgb = [255, 255, 255];

async function jpeg(at: (x: number, y: number) => Rgb): Promise<Buffer> {
    const px = Buffer.alloc(256 * 256 * 3);
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) px.set(at(x, y), (y * 256 + x) * 3);
    return sharp(px, { raw: { width: 256, height: 256, channels: 3 } }).jpeg().toBuffer();
}

async function pixels(bytes: Buffer): Promise<(x: number, y: number) => Rgb> {
    const raw = await sharp(bytes).raw().toBuffer();
    return (x, y) => [raw[(y * 256 + x) * 3]!, raw[(y * 256 + x) * 3 + 1]!, raw[(y * 256 + x) * 3 + 2]!];
}

function expectNear(got: Rgb, want: Rgb): void {
    got.forEach((v, i) => expect(Math.abs(v - want[i]!)).toBeLessThanOrEqual(20));
}

describe('OrthoMosaic', () => {
    it('hands back a whole tile byte for byte', async () => {
        const whole = await jpeg(() => RED);
        const m = new OrthoMosaic();
        expect(await m.add(2025, whole)).toBe(true);
        expect(await m.finish()).toEqual({ bytes: whole, year: 2025, years: [2025] });
    });

    it('joins two years along a slanted edge with no white left at the seam', async () => {
        const m = new OrthoMosaic();
        expect(await m.add(2025, await jpeg((x, y) => (x + y / 3 < 120 ? RED : WHITE)))).toBe(false);
        expect(await m.add(2023, await jpeg((x, y) => (x + y / 3 < 110 ? WHITE : GREEN)))).toBe(true);
        const tile = (await m.finish())!;
        expect(tile).toMatchObject({ year: 2023, years: [2025, 2023] });
        const at = await pixels(tile.bytes);
        expectNear(at(20, 100), RED);
        expectNear(at(220, 100), GREEN);
        let palest = 0;
        for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) palest = Math.max(palest, Math.min(...at(x, y)));
        // White has a least channel of 255; red and green here have 40.
        expect(palest).toBeLessThan(160);
    });

    it('leaves a white roof inside the photo alone', async () => {
        const roof = await jpeg((x, y) => (x > 100 && x < 180 && y > 100 && y < 180 ? WHITE : RED));
        const m = new OrthoMosaic();
        expect(await m.add(2025, roof)).toBe(true);
        expect((await m.finish())!.bytes).toEqual(roof);
    });

    it('leaves a white roof that reaches the border, but no corner, alone', async () => {
        const roof = await jpeg((x, y) => (x < 90 && y > 80 && y < 170 ? WHITE : RED));
        const m = new OrthoMosaic();
        expect(await m.add(2025, roof)).toBe(true);
        expect((await m.finish())!.bytes).toEqual(roof);
    });

    it('draws plain ground where no year has a photo', async () => {
        const half = await jpeg((x) => (x < 128 ? RED : WHITE));
        const m = new OrthoMosaic();
        expect(await m.add(2025, half)).toBe(false);
        expect(await m.add(2024, half)).toBe(false);
        const tile = (await m.finish())!;
        expect(tile).toMatchObject({ year: 2025, years: [2025] });
        const at = await pixels(tile.bytes);
        expectNear(at(40, 128), RED);
        expectNear(at(220, 128), ORTHO_GROUND_RGB);
    });

    it('is null when every year is white', async () => {
        const m = new OrthoMosaic();
        expect(await m.add(2025, await jpeg(() => WHITE))).toBe(false);
        expect(await m.finish()).toBeNull();
    });

    it('never mixes bytes it cannot read into a photo', async () => {
        const m = new OrthoMosaic();
        await m.add(2025, await jpeg((x) => (x < 128 ? RED : WHITE)));
        expect(await m.add(2024, Buffer.alloc(7563))).toBe(false);
        expect(await m.finish()).toMatchObject({ year: 2025, years: [2025] });
    });
});
