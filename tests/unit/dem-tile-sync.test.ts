/**
 * dem-tile-sync (#3549): the daily job hands `syncDemTiles` a fetcher that is
 * bounded in time, reads bytes only from a 200, and passes the sea's 404
 * through for the sync to record — and it reports what it did.
 */
jest.mock('@/lib/terrain/dem-tiles', () => ({ syncDemTiles: jest.fn() }));

import { syncDemTiles } from '@/lib/terrain/dem-tiles';
import { runDemTileSync } from '@/app-layer/jobs/dem-tile-sync';

const sync = syncDemTiles as jest.Mock;
const db = {} as never;

beforeEach(() => sync.mockReset());

describe('runDemTileSync', () => {
    it('fetches with a timeout and hands the bytes of a 200 to the sync', async () => {
        const seen: Array<{ status: number; bytes: Buffer | null }> = [];
        sync.mockImplementation(async (_db, fetchTile) => {
            seen.push(await fetchTile('https://tiles.example/N43_E024.tif'));
            return { needed: 2, loaded: ['N43_E024'], absent: [], alreadyLoaded: 1 };
        });
        const fetchImpl = jest.fn(async () => ({
            status: 200, ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        }));

        const r = await runDemTileSync(db, fetchImpl);

        expect(fetchImpl).toHaveBeenCalledWith('https://tiles.example/N43_E024.tif', { signal: expect.any(AbortSignal) });
        expect(seen[0]).toEqual({ status: 200, bytes: Buffer.from([1, 2, 3]) });
        expect(r).toEqual({ needed: 2, alreadyHeld: 1, loaded: ['N43_E024'], absent: [] });
    });

    it('passes a 404 through with no bytes, so the sync records the sea', async () => {
        let got: { status: number; bytes: Buffer | null } | null = null;
        sync.mockImplementation(async (_db, fetchTile) => {
            got = await fetchTile('https://tiles.example/N42_E028.tif');
            return { needed: 1, loaded: [], absent: ['N42_E028'], alreadyLoaded: 0 };
        });
        const fetchImpl = jest.fn(async () => ({ status: 404, ok: false, arrayBuffer: async () => new ArrayBuffer(0) }));

        const r = await runDemTileSync(db, fetchImpl);

        expect(got).toEqual({ status: 404, bytes: null });
        expect(r.absent).toEqual(['N42_E028']);
    });

    it('a quiet day fetches nothing', async () => {
        sync.mockResolvedValue({ needed: 1, loaded: [], absent: [], alreadyLoaded: 1 });
        const fetchImpl = jest.fn();
        const r = await runDemTileSync(db, fetchImpl);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(r).toEqual({ needed: 1, alreadyHeld: 1, loaded: [], absent: [] });
    });
});
