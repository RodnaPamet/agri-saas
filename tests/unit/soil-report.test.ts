/**
 * A laboratory's report into filled forms (#4012).
 *
 * What is held: a figure whose unit is not known, or that no field can have, is
 * left out and named; the day of the sample is never made up; nothing is stored;
 * and the paper is stripped before the AI sees it. The reports are invented.
 */
const reader = jest.fn();
const available = { report: true };
jest.mock('@/app-layer/ai/soil-report-reader', () => ({
    readSoilReport: (...a: unknown[]) => reader(...a),
    soilReportReaderAvailable: () => available.report,
}));
const ready = jest.fn();
jest.mock('@/app-layer/ai/attached-file', () => ({
    ...jest.requireActual('@/app-layer/ai/attached-file'),
    readyForReading: (...a: unknown[]) => ready(...a),
}));
const budget = jest.fn();
jest.mock('@/app-layer/ai/budget-reservation', () => ({ withAiBudget: (...a: unknown[]) => budget(...a) }));
const ledger = jest.fn();
jest.mock('@/app-layer/ai/usage', () => ({ recordAiUsage: (...a: unknown[]) => ledger(...a) }));

import type { SoilReportRead, SoilReportSample } from '@/app-layer/ai/soil-report-reader';
import { CreateSoilAnalysisSchema } from '@/app-layer/schemas/parcel-history.schemas';
import { filledAnalyses, scanSoilReport, SOIL_REPORT_MAX_SAMPLES } from '@/app-layer/usecases/soil-report';
import { makeRequestContext } from '../helpers/make-context';

const sample = (over: Partial<SoilReportSample> = {}): SoilReportSample => ({
    place: 'Проба 1', depthFromCm: 0, depthToCm: 30, phWater: null, phKcl: 5.6, humusPct: 2.35,
    mineralNitrogen: null, mineralNitrogenIsMgPerKg: false, totalNitrogenPct: null,
    phosphorus: 8.4, phosphorusUnit: 'P2O5_MG_100G', potassium: null, potassiumUnit: null, ...over,
});
const report = (samples: SoilReportSample[], over: Partial<SoilReportRead> = {}): SoilReportRead => ({
    isSoilReport: true, laboratory: 'Тестова лаборатория', sampledOn: '2026-09-14', samples, ...over,
});
const one = (over: Partial<SoilReportSample>, of: Partial<SoilReportRead> = {}) => filledAnalyses(report([sample(over)], of)).samples[0]!;

describe('what a sample becomes', () => {
    it('is the form as the paper says it, and the form takes it', () => {
        const { place, analysis, leftOut } = one({});
        expect({ place, leftOut }).toEqual({ place: 'Проба 1', leftOut: [] });
        expect(analysis).toMatchObject({
            sampledOn: '2026-09-14', laboratory: 'Тестова лаборатория', depthFromCm: 0, depthToCm: 30,
            phKcl: 5.6, humusPct: 2.35, phosphorus: 8.4, phosphorusUnit: 'P2O5_MG_100G', potassium: null, potassiumUnit: null,
        });
        expect(CreateSoilAnalysisSchema.safeParse(analysis).success).toBe(true);
    });

    it.each([
        ['phosphorus in a unit we do not keep', { phosphorusUnit: null }, 'phosphorus'],
        ['mineral nitrogen not in mg/kg', { mineralNitrogen: 12, mineralNitrogenIsMgPerKg: false }, 'mineralNitrogen'],
        ['a pH with its comma lost', { phKcl: 56 }, 'phKcl'],
    ])('%s is left out and named, not adjusted', (_what, over, name) => {
        const { analysis, leftOut } = one(over);
        expect(leftOut).toEqual([name]);
        expect(analysis).toMatchObject({ [name]: null, humusPct: 2.35 });
        if (name === 'phosphorus') expect(analysis.phosphorusUnit).toBeNull();
    });

    it.each([
        ['no day', null], ['a day that is none', '2026-02-31'], ['a day to come', '2999-01-01'], ['words', '14 септември'],
    ])('%s is left for the person to say', (_what, sampledOn) => {
        expect(one({}, { sampledOn }).analysis.sampledOn).toBeNull();
    });

    it('half a depth is none', () => {
        expect(one({ depthToCm: null }).analysis).toMatchObject({ depthFromCm: null, depthToCm: null });
    });

    it('a sample with nothing measured is not offered, and one with only what we cannot keep is', () => {
        const bare = { phKcl: null, humusPct: null, phosphorus: null, phosphorusUnit: null };
        expect(filledAnalyses(report([sample(bare), sample()])).samples).toHaveLength(1);
        expect(one({ ...bare, potassium: 200 }).leftOut).toEqual(['potassium']);
    });

    it('says how many samples are beyond the first ones', () => {
        const many = Array.from({ length: SOIL_REPORT_MAX_SAMPLES + 3 }, () => sample());
        expect(filledAnalyses(report(many))).toMatchObject({ more: 3 });
    });
});

describe('reading one', () => {
    const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
    const owner = makeRequestContext('OWNER');
    const usage = { model: 'claude-sonnet-4-6', promptTokens: 2000, completionTokens: 300, totalTokens: 2300 };

    beforeEach(() => {
        jest.clearAllMocks();
        available.report = true;
        ready.mockResolvedValue({ bytes: Buffer.from('stripped'), pages: 1 });
        budget.mockImplementation(async (_ctx: unknown, _n: unknown, run: () => unknown) => run());
        reader.mockResolvedValue({ read: report([sample()]), usage });
    });

    it('shows the AI the stripped copy, and writes down what it cost', async () => {
        expect((await scanSoilReport(owner, JPEG)).samples).toHaveLength(1);
        expect(reader).toHaveBeenCalledWith({ bytes: Buffer.from('stripped'), mimeType: 'image/jpeg' });
        expect(ledger).toHaveBeenCalledWith(owner, expect.objectContaining({ task: 'soil-report', totalTokens: 2300 }));
    });

    it.each([
        ['nothing usable', null],
        ['some other paper', report([sample()], { isSoilReport: false })],
        ['no samples in it', report([])],
    ])('%s is not recognised, and still paid for', async (_name, read) => {
        reader.mockResolvedValue({ read, usage });
        await expect(scanSoilReport(owner, JPEG)).rejects.toMatchObject({ code: 'SOIL_REPORT_NOT_RECOGNISED' });
        expect(ledger).toHaveBeenCalledTimes(1);
    });

    it('spends nothing on a reader, a long PDF, or a file that is neither', async () => {
        await expect(scanSoilReport(makeRequestContext('READER'), JPEG)).rejects.toMatchObject({ code: 'WRITE_FORBIDDEN_FOR_ROLE' });
        await expect(scanSoilReport(owner, Buffer.from('plain text'))).rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
        ready.mockResolvedValue(null);
        await expect(scanSoilReport(owner, Buffer.from('%PDF-1.7 x'))).rejects.toMatchObject({ code: 'SOIL_REPORT_TOO_MANY_PAGES' });
        available.report = false;
        await expect(scanSoilReport(owner, JPEG)).rejects.toMatchObject({ code: 'SOIL_REPORT_UNAVAILABLE' });
        expect(budget).not.toHaveBeenCalled();
    });
});
