/**
 * Which ДЗЕС 8б feature a woody patch is (#3575): the thresholds are the
 * orders' (`DZES8_FEATURES`), the shape rules this module's reading of them.
 */
import { classifyCanopyPatches, type CanopyPatch } from '@/lib/regulatory/landscape-features';

let n = 0;
function patch(over: Partial<CanopyPatch> = {}): CanopyPatch {
    n++;
    return {
        cluster: n, geojson: `{"n":${n}}`, areaM2: 50, lengthM: 8, widthM: 7, maxHeightM: 10, lon: 24.6, lat: 43.4,
        clusterMembers: 1, clusterGeojson: `{"c":${n}}`, clusterAreaM2: 50, clusterLengthM: 8, clusterWidthM: 7,
        ...over,
    };
}

describe('classifyCanopyPatches', () => {
    it('a compact crown is a single tree; a wider one a tree group', () => {
        const r = classifyCanopyPatches([patch({ areaM2: 80 }), patch({ areaM2: 900, lengthM: 35, widthM: 30 })]);
        expect(r.features.map((f) => f.kind)).toEqual(['SINGLE_TREE', 'TREE_GROUP']);
    });

    it('a crown under 4 m across is not a counted tree', () => {
        // 4 m across is 12.6 m².
        const r = classifyCanopyPatches([patch({ areaM2: 10, lengthM: 3.5, widthM: 3.5 }), patch({ areaM2: 13 })]);
        expect(r.noise).toBe(1);
        expect(r.features).toHaveLength(1);
    });

    it('over 0.3 ha is woodland, left out and measured', () => {
        const r = classifyCanopyPatches([patch({ areaM2: 3001, lengthM: 80, widthM: 40 })]);
        expect(r.features).toHaveLength(0);
        expect(r.woodlandM2).toBe(3001);
    });

    it('a continuous long, narrow strip 1–15 m wide is a hedge or woody strip', () => {
        const r = classifyCanopyPatches([patch({ areaM2: 320, lengthM: 80, widthM: 4 })]);
        expect(r.features[0]!.kind).toBe('HEDGEROW');
    });

    it('a strip wider than 15 m is not a hedge', () => {
        const r = classifyCanopyPatches([patch({ areaM2: 2000, lengthM: 100, widthM: 20 })]);
        expect(r.features[0]!.kind).toBe('TREE_GROUP');
    });

    it('three or more separate crowns in a line make ONE tree row', () => {
        const row = { cluster: 900, clusterMembers: 4, clusterGeojson: '{"row":1}', clusterAreaM2: 113, clusterLengthM: 30, clusterWidthM: 6 };
        const r = classifyCanopyPatches([
            patch({ ...row, areaM2: 28, maxHeightM: 9 }),
            patch({ ...row, areaM2: 28, maxHeightM: 11 }),
            patch({ ...row, areaM2: 28, maxHeightM: 8 }),
            patch({ ...row, areaM2: 29, maxHeightM: 9 }),
        ]);
        expect(r.features).toEqual([expect.objectContaining({ kind: 'TREE_ROW', geojson: '{"row":1}', lengthM: 30, maxHeightM: 11 })]);
    });

    it('two crowns are not a row, and a cluster that is not long is not one either', () => {
        const pair = { cluster: 901, clusterMembers: 2, clusterLengthM: 20, clusterWidthM: 6, clusterAreaM2: 56 };
        const blob = { cluster: 902, clusterMembers: 5, clusterLengthM: 20, clusterWidthM: 18, clusterAreaM2: 140 };
        const r = classifyCanopyPatches([
            patch({ ...pair, areaM2: 28 }), patch({ ...pair, areaM2: 28 }),
            patch({ ...blob, areaM2: 28 }), patch({ ...blob, areaM2: 28 }), patch({ ...blob, areaM2: 28 }), patch({ ...blob, areaM2: 28 }), patch({ ...blob, areaM2: 28 }),
        ]);
        expect(r.features.every((f) => f.kind === 'SINGLE_TREE')).toBe(true);
        expect(r.features).toHaveLength(7);
    });
});
