/**
 * «Риск»'s stored readings are re-read when the scene-selection rules change
 * — #2837 (owner 2026-11-07), carried across the move off Earth Engine.
 *
 * Until #3585 this file pinned four decisions inside Earth Engine's
 * computation graph, which nothing in the repo could evaluate. That graph is
 * gone (#3523); the cloud judgement now lives in `parcel-indices.ts`, where
 * `tests/unit/parcel-indices.test.ts` RUNS it — cloud judged over the parcel,
 * half clear kept, less dropped — so asserting it on source text here would
 * prove less than the test already does.
 *
 * What still needs a source-text guard is the one silent decision: the
 * watermark. Every stored reading carries the `SCENE_SELECTION_VERSION` it
 * was computed under, and the usecase re-reads a parcel whose watermark is
 * not the current one. If that comparison went, or the constant fell back to
 * a number Earth Engine used, every parcel would keep serving the old answer
 * and no behavioural test would fail.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { blankNonCode } from '../helpers/blank-non-code';

/** The last version Earth Engine's scene selection stored (earth-engine.ts, removed by #3523). */
const LAST_EARTH_ENGINE_VERSION = 2;

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');

describe('the scene-selection version moved with the rules', () => {
    it('SCENE_SELECTION_VERSION is declared exactly once, in our pipeline, past every Earth Engine version', () => {
        const own = blankNonCode(read('src/lib/imagery/parcel-indices.ts'));
        const all = [...own.matchAll(/export const SCENE_SELECTION_VERSION = (\d+)/g)];
        expect(all).toHaveLength(1);
        // Equal would let an Earth Engine watermark pass as ours, and the old
        // passes would never be re-read.
        expect(Number(all[0]![1])).toBeGreaterThan(LAST_EARTH_ENGINE_VERSION);
    });

    it('the parcel-risk usecase compares the stored version to that constant', () => {
        const usecase = blankNonCode(read('src/app-layer/usecases/parcel-risk.ts'));
        expect(usecase).toMatch(/SCENE_SELECTION_VERSION,[\s\S]*?\} from '@\/lib\/imagery\/parcel-indices'/);
        expect(usecase).toMatch(/coveredAlgo === SCENE_SELECTION_VERSION/);
    });
});
