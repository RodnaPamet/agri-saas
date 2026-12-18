/**
 * The tiled cloud-optimised GeoTIFF window reader (#3582): a small synthetic
 * tiled TIFF — uint16 and uint8, with and without the predictor — read back
 * exactly, fetching only the tiles a window touches.
 */
import { readCogWindow } from '@/lib/imagery/cog-window';
import { tiledTiff } from '../helpers/tiled-tiff';

describe('readCogWindow', () => {
    const value = (r: number, c: number) => (r * 131 + c * 7) % 4000;

    it('reads a 16-bit window across tile edges, undoing the predictor', async () => {
        const t = tiledTiff({ W: 100, H: 90, tile: 32, bits: 16, predictor: 2, value });
        const w = await readCogWindow('u', { col0: 20, row0: 25, col1: 45, row1: 40 }, t.fetchRange);
        expect(w).toMatchObject({ width: 25, height: 15, bits: 16 });
        for (let r = 0; r < 15; r++) for (let c = 0; c < 25; c++) expect(w.data[r * 25 + c]).toBe(value(25 + r, 20 + c));
        // Columns 20–44 and rows 25–39 touch tiles (0,0) (0,1) (1,0) (1,1) of a 4-wide grid.
        expect(t.tileReads.sort((a, b) => a - b)).toEqual([0, 1, 4, 5]);
    });

    it('reads 8-bit without the predictor', async () => {
        const t = tiledTiff({ W: 64, H: 64, tile: 32, bits: 8, predictor: 1, value: (r, c) => (r + c) % 13 });
        const w = await readCogWindow('u', { col0: 30, row0: 30, col1: 34, row1: 33 }, t.fetchRange);
        expect(w.bits).toBe(8);
        expect([...w.data]).toEqual([0, 1, 2, 3, 1, 2, 3, 4, 2, 3, 4, 5].map((_, i) => ((30 + Math.floor(i / 4)) + (30 + (i % 4))) % 13));
    });

    it('pixels past the image edge read as 0', async () => {
        const t = tiledTiff({ W: 40, H: 40, tile: 32, bits: 16, predictor: 2, value: () => 7 });
        const w = await readCogWindow('u', { col0: 38, row0: 0, col1: 42, row1: 1 }, t.fetchRange);
        expect([...w.data]).toEqual([7, 7, 0, 0]);
    });

    it('refuses a window larger than a field', async () => {
        const t = tiledTiff({ W: 64, H: 64, tile: 32, bits: 8, predictor: 1, value: () => 1 });
        await expect(readCogWindow('u', { col0: 0, row0: 0, col1: 3000, row1: 3000 }, t.fetchRange)).rejects.toThrow(/larger than one field/);
    });
});
