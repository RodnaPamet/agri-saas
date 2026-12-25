/**
 * Machines, grain and planning from a sentence (#3891).
 *
 * What is held: only what was said travels, a record is found by the person's
 * words or asked about, a contract's other side never goes back to the model,
 * and nobody who may not write is offered a form.
 */
const mocks = {
    assertModuleEnabled: jest.fn<Promise<void>, unknown[]>(),
    listAssets: jest.fn<Promise<unknown>, unknown[]>(),
    listBins: jest.fn<Promise<unknown>, unknown[]>(),
    listContracts: jest.fn<Promise<unknown>, unknown[]>(),
    listCropPlans: jest.fn<Promise<unknown>, unknown[]>(),
    listCropTypes: jest.fn<Promise<unknown>, unknown[]>(),
    listLocationsPaginated: jest.fn<Promise<unknown>, unknown[]>(),
    listParcelPlaceOptions: jest.fn<Promise<unknown>, unknown[]>(),
    listSeasons: jest.fn<Promise<unknown>, unknown[]>(),
    listYieldRecords: jest.fn<Promise<unknown>, unknown[]>(),
};
/** The real module, with the named reads answered here. */
const withMocks = (path: string, ...names: (keyof typeof mocks)[]) => ({
    ...(jest.requireActual(path) as object),
    ...Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => mocks[n](...a)])),
});
jest.mock('@/app-layer/usecases/asset', () => withMocks('@/app-layer/usecases/asset', 'listAssets'));
jest.mock('@/app-layer/usecases/contract', () => withMocks('@/app-layer/usecases/contract', 'listContracts'));
jest.mock('@/app-layer/usecases/crop-planning', () =>
    withMocks('@/app-layer/usecases/crop-planning', 'listCropPlans', 'listCropTypes', 'listSeasons'));
jest.mock('@/app-layer/usecases/grain-bin', () => withMocks('@/app-layer/usecases/grain-bin', 'listBins'));
jest.mock('@/app-layer/usecases/location', () => withMocks('@/app-layer/usecases/location', 'listLocationsPaginated'));
jest.mock('@/app-layer/usecases/modules', () => withMocks('@/app-layer/usecases/modules', 'assertModuleEnabled'));
jest.mock('@/app-layer/usecases/parcel', () => withMocks('@/app-layer/usecases/parcel', 'listParcelPlaceOptions'));
jest.mock('@/app-layer/usecases/yield-record', () => withMocks('@/app-layer/usecases/yield-record', 'listYieldRecords'));

import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { PAGE_FORMS, type PageFormName, readPageForm } from '@/lib/assistant/page-forms';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('OWNER');
const access = (pageForms: readonly PageFormName[] = PAGE_FORMS) =>
    ({ farmData: true, proposals: ['page_form'], pageForms }) as const;
const ask = (part: 'machine' | 'grain' | 'planning', args: Record<string, unknown>, pageForms?: readonly PageFormName[]) =>
    runTool(ctx, `propose_${part}_form`, JSON.stringify(args), access(pageForms));

const CONTRACT = (id: string, counterparty: string, commodity: string, key: string | null) =>
    ({ id, counterparty, commodity, key, season: { id: 's1', name: 'Реколта 2026' } });

beforeEach(() => {
    jest.clearAllMocks();
    mocks.assertModuleEnabled.mockResolvedValue(undefined);
    mocks.listAssets.mockResolvedValue([
        { id: 'm1', name: 'Синият', manufacturer: 'New Holland', model: 'T7', serialNumber: null },
        { id: 'm2', name: 'Комбайн 1', manufacturer: 'Claas', model: 'Lexion', serialNumber: 'CL-1' },
        { id: 'm3', name: 'Комбайн 2', manufacturer: 'Claas', model: 'Tucano', serialNumber: 'CL-2' },
    ]);
    mocks.listBins.mockResolvedValue([{ id: 'b1', name: 'Силоз 1', key: null }, { id: 'b2', name: 'Силоз 2', key: 'С-2' }]);
    mocks.listContracts.mockResolvedValue({
        rows: [
            CONTRACT('c1', 'Мелница Тест ООД', 'Пшеница', 'Д-14'),
            CONTRACT('c2', 'Мелница Тест ООД', 'Царевица', 'Д-15'),
            CONTRACT('c3', 'Елена Тестова', 'Ечемик', null),
        ],
    });
    mocks.listCropPlans.mockResolvedValue([
        { id: 'k1', name: 'Домати ранни', cropType: { name: 'Домат' }, season: { name: 'Пролет 2027' }, location: null },
    ]);
    mocks.listCropTypes.mockResolvedValue([{ id: 'ct1', name: 'Wheat' }, { id: 'ct2', name: 'Домат' }]);
    mocks.listSeasons.mockResolvedValue([{ id: 's1', name: 'Пролет 2027' }, { id: 's2', name: 'Есен 2027' }]);
    mocks.listYieldRecords.mockResolvedValue({
        rows: [
            { id: 'y1', commodity: 'Пшеница', location: { id: 'l1', name: 'Север' }, season: null, harvestedAt: new Date('2026-07-10T00:00:00Z') },
            { id: 'y2', commodity: 'Ечемик', location: { id: 'l1', name: 'Север' }, season: null, harvestedAt: new Date('2026-06-20T00:00:00Z') },
        ],
    });
    mocks.listLocationsPaginated.mockResolvedValue({ items: [{ id: 'l1', name: 'Север' }, { id: 'l2', name: 'Юг' }], pageInfo: { hasNextPage: false } });
    mocks.listParcelPlaceOptions.mockResolvedValue([
        { id: 'p1', name: 'Парцел 1', cadastralId: null, cropType: 'Пшеница', locationId: 'l1', locationName: 'Север' },
        { id: 'p2', name: 'Парцел 2', cadastralId: null, cropType: null, locationId: 'l2', locationName: 'Юг' },
    ]);
});

describe('a new record', () => {
    it.each<[string, 'machine' | 'grain' | 'planning', Record<string, unknown>, Record<string, unknown>]>([
        ['a machine', 'machine',
            { form: 'machine', name: 'Нов трактор', type: 'TRACTOR', cost: 90000 },
            { form: 'machine', name: 'Нов трактор', type: 'TRACTOR', purchaseCost: 90000, web: '/assets' }],
        ['a service of a machine', 'machine',
            { form: 'service', machine: 'синия', work: 'SERVICE', doneOn: '2026-12-20', meter: 4200 },
            { form: 'service', chosenMachine: { id: 'm1', label: 'Синият' }, kind: 'SERVICE', doneOn: '2026-12-20', meterAtService: 4200, web: '/assets/m1' }],
        ['a contract', 'grain',
            { form: 'contract', counterparty: 'Мелница Нова', contractType: 'SALE', crop: 'пшеницата', tonnes: 200, pricePerTonne: 195 },
            { form: 'contract', counterparty: 'Мелница Нова', type: 'SALE', commodity: 'Пшеница', volumeTonnes: 200, pricePerTonne: 195, web: '/grain/contracts' }],
        ['a delivery', 'grain',
            { form: 'delivery', contract: 'Д-14', tonnes: 24.5, day: '2026-12-24' },
            { form: 'delivery', chosenContract: { id: 'c1', label: 'Д-14' }, tonnes: 24.5, deliveredAt: '2026-12-24', web: '/grain/contracts' }],
        ['a silo', 'grain',
            { form: 'bin', name: 'Силоз 3', storeKind: 'BIN', tonnes: 500 },
            { form: 'bin', name: 'Силоз 3', kind: 'BIN', capacityTonnes: 500, web: '/grain/bins' }],
        ['a yield', 'grain',
            { form: 'yield', blockName: 'Юг', crop: 'ечемик', tonnes: 80, areaDca: 150 },
            { form: 'yield', chosenBlock: { id: 'l2', label: 'Юг' }, commodity: 'Ечемик', grossTonnes: 80, areaDca: 150, web: '/grain/yield' }],
        ['a season', 'planning',
            { form: 'season', name: 'Зима 2027', startDate: '2027-01-01' },
            { form: 'season', name: 'Зима 2027', startDate: '2027-01-01', web: '/planning/seasons' }],
        ['a variety, its crop found by the other name for it', 'planning',
            { form: 'variety', crop: 'пшеница', name: 'Енола', daysToMaturity: 240 },
            { form: 'variety', chosenCrop: { id: 'ct1', label: 'Wheat' }, name: 'Енола', daysToMaturity: 240, web: '/planning' }],
        ['a plan, whose parcel brings its block', 'planning',
            { form: 'crop_plan', crop: 'домати', season: 'пролет', parcelNumber: '2', successions: 3 },
            {
                form: 'crop_plan', chosenCrop: { id: 'ct2', label: 'Домат' }, chosenSeason: { id: 's1', label: 'Пролет 2027' },
                chosenParcel: { id: 'p2', label: expect.stringContaining('2') }, chosenBlock: { id: 'l2', label: 'Юг' }, successions: 3, web: '/planning',
            }],
    ])('%s carries only what was said, and the browser can read it', async (_what, part, args, draft) => {
        const out = await ask(part, args);
        expect(out.proposal).toEqual({ kind: 'page_form', draft });
        expect(readPageForm(out.proposal?.draft)).not.toBeNull();
    });
});

describe('correcting a saved one', () => {
    it.each<[string, 'machine' | 'grain' | 'planning', Record<string, unknown>, Record<string, unknown>]>([
        ['a silo', 'grain', { form: 'bin', correct: 'силоз 2', tonnes: 600 },
            { form: 'bin', record: { id: 'b2', label: 'Силоз 2' }, capacityTonnes: 600, web: '/grain/bins/b2' }],
        ['a yield by its block and crop', 'grain', { form: 'yield', correct: 'пшеница Север', moisturePct: 12 },
            { form: 'yield', record: { id: 'y1', label: 'Север, Пшеница, 10.07.2026' }, moisturePct: 12, web: '/grain/yield' }],
        ['a plan', 'planning', { form: 'crop_plan', correct: 'домати ранни', firstSowDate: '2027-04-10' },
            { form: 'crop_plan', record: { id: 'k1', label: 'Домати ранни' }, firstSowDate: '2027-04-10', web: '/planning/k1' }],
    ])('%s: the record and the changed value, nothing else', async (_what, part, args, draft) => {
        expect((await ask(part, args)).proposal).toEqual({ kind: 'page_form', draft });
    });

    it('asks what to change when only the record was named', async () => {
        const out = await ask('grain', { form: 'bin', correct: 'силоз 2' });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/what to change/);
    });

    it('a service is only ever added', async () => {
        const out = await ask('machine', { form: 'service', correct: 'ремонта', cost: 10 });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/only adds/);
    });
});

describe('what is asked about instead of guessed', () => {
    it.each<[string, 'machine' | 'grain' | 'planning', Record<string, unknown>, RegExp]>([
        ['two machines of one name', 'machine', { form: 'service', machine: 'комбайн' }, /2 fit|which machine/],
        ['a machine the farm does not have', 'machine', { form: 'service', machine: 'хеликоптер' }, /No machine/],
        ['a delivery without its tonnes', 'grain', { form: 'delivery', contract: 'Д-14' }, /how many tonnes/],
        ['a crop the planning list does not have', 'planning', { form: 'variety', crop: 'ананас', name: 'x' }, /no such crop/],
        ['a value the form has no place for', 'grain', { form: 'bin', name: 'Силоз 4', moisturePct: 12 }, /no place for: moisturePct/],
        ['a value no such form takes', 'grain', { form: 'yield', crop: 'пшеница', tonnes: 5, moisturePct: 400 }, /does not take/],
    ])('%s', async (_what, part, args, says) => {
        const out = await ask(part, args);
        expect(out).toMatchObject({ ok: true, proposal: null });
        expect(out.content).toMatch(says);
    });

    it('two contracts with one mill: neither its full name nor the other’s goes back', async () => {
        const out = await ask('grain', { form: 'delivery', contract: 'мелница', tonnes: 5 });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/number of the contract/);
        for (const name of ['Мелница Тест', 'Елена', 'Д-15']) expect(out.content).not.toContain(name);
    });

    it('the crop tells the two contracts apart', async () => {
        const { proposal } = await ask('grain', { form: 'delivery', contract: 'мелница царевица', tonnes: 5 });
        expect(proposal?.draft).toMatchObject({ chosenContract: { id: 'c2', label: 'мелница царевица' } });
    });
});

describe('who and which app', () => {
    it('a person who may only look gets no form', async () => {
        const out = await runTool(makeRequestContext('READER'), 'propose_grain_form', JSON.stringify({ form: 'bin', name: 'Силоз 4' }), access());
        expect(out.proposal ?? null).toBeNull();
        expect(mocks.listBins).not.toHaveBeenCalled();
    });

    it('a module that is off keeps its forms closed', async () => {
        mocks.assertModuleEnabled.mockRejectedValue(new Error('MODULE_DISABLED'));
        for (const [part, args] of [['grain', { form: 'bin', name: 'x' }], ['planning', { form: 'season', name: 'x' }]] as const) {
            expect((await ask(part, args)).proposal ?? null).toBeNull();
        }
        expect((await ask('machine', { form: 'machine', name: 'x' })).proposal).not.toBeNull();
    });

    it('the tool names only the forms the app opens, and runs no other', async () => {
        const def = toolDefs(access(['bin', 'season'])).filter((d) => d.name.endsWith('_form'));
        expect(def.map((d) => d.name).sort()).toEqual(['propose_grain_form', 'propose_planning_form']);
        expect(JSON.stringify(def)).not.toMatch(/counterparty|chosenCrop|firstSowDate/);
        expect((await ask('grain', { form: 'bin', name: 'x' }, ['bin'])).proposal).not.toBeNull();
        expect((await ask('grain', { form: 'contract', counterparty: 'x' }, ['bin'])).proposal ?? null).toBeNull();
    });
});
