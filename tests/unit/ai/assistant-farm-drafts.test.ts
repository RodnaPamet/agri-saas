/**
 * Machines, grain, planning, rent, the farm and its products from a sentence (#3891).
 *
 * What is held: only what was said travels, a record is found by the person's
 * words or asked about, a contract's other side never goes back to the model,
 * and nobody who may not write is offered a form.
 */
const mocks = {
    assertModuleEnabled: jest.fn<Promise<void>, unknown[]>(),
    isFeatureEnabled: jest.fn<Promise<boolean>, unknown[]>(),
    listAssets: jest.fn<Promise<unknown>, unknown[]>(),
    listAssignableUsers: jest.fn<Promise<unknown>, unknown[]>(),
    listBins: jest.fn<Promise<unknown>, unknown[]>(),
    listContracts: jest.fn<Promise<unknown>, unknown[]>(),
    listCropPlans: jest.fn<Promise<unknown>, unknown[]>(),
    listCropTypes: jest.fn<Promise<unknown>, unknown[]>(),
    listEvidence: jest.fn<Promise<unknown>, unknown[]>(),
    listLandOwners: jest.fn<Promise<unknown>, unknown[]>(),
    listLocationsPaginated: jest.fn<Promise<unknown>, unknown[]>(),
    listLogEntriesPaginated: jest.fn<Promise<unknown>, unknown[]>(),
    listParcelPlaceOptions: jest.fn<Promise<unknown>, unknown[]>(),
    listSeasons: jest.fn<Promise<unknown>, unknown[]>(),
    listTenantLeases: jest.fn<Promise<unknown>, unknown[]>(),
    listUnits: jest.fn<Promise<unknown>, unknown[]>(),
    listYieldRecords: jest.fn<Promise<unknown>, unknown[]>(),
};
/** The real module, with the named reads answered here. */
const withMocks = (path: string, ...names: (keyof typeof mocks)[]) => ({
    ...(jest.requireActual(path) as object),
    ...Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => mocks[n](...a)])),
});
jest.mock('@/app-layer/usecases/asset', () => withMocks('@/app-layer/usecases/asset', 'listAssets'));
jest.mock('@/app-layer/usecases/catalog', () => withMocks('@/app-layer/usecases/catalog', 'listUnits'));
jest.mock('@/app-layer/usecases/contract', () => withMocks('@/app-layer/usecases/contract', 'listContracts'));
jest.mock('@/app-layer/usecases/crop-planning', () =>
    withMocks('@/app-layer/usecases/crop-planning', 'listCropPlans', 'listCropTypes', 'listSeasons'));
jest.mock('@/app-layer/usecases/evidence', () => withMocks('@/app-layer/usecases/evidence', 'listEvidence'));
jest.mock('@/app-layer/usecases/grain-bin', () => withMocks('@/app-layer/usecases/grain-bin', 'listBins'));
jest.mock('@/app-layer/usecases/journal', () => withMocks('@/app-layer/usecases/journal', 'listLogEntriesPaginated'));
jest.mock('@/lib/feature-flags', () => withMocks('@/lib/feature-flags', 'isFeatureEnabled'));
jest.mock('@/app-layer/usecases/land-owners', () => withMocks('@/app-layer/usecases/land-owners', 'listLandOwners'));
jest.mock('@/app-layer/usecases/location', () => withMocks('@/app-layer/usecases/location', 'listLocationsPaginated'));
jest.mock('@/app-layer/usecases/modules', () => withMocks('@/app-layer/usecases/modules', 'assertModuleEnabled'));
jest.mock('@/app-layer/usecases/parcel', () => withMocks('@/app-layer/usecases/parcel', 'listParcelPlaceOptions'));
jest.mock('@/app-layer/usecases/parcel-lease', () => withMocks('@/app-layer/usecases/parcel-lease', 'listTenantLeases'));
jest.mock('@/app-layer/usecases/tenant-admin', () => withMocks('@/app-layer/usecases/tenant-admin', 'listAssignableUsers'));
jest.mock('@/app-layer/usecases/yield-record', () => withMocks('@/app-layer/usecases/yield-record', 'listYieldRecords'));

import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { PAGE_FORMS, type PageFormName, readPageForm } from '@/lib/assistant/page-forms';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('OWNER');
const access = (pageForms: readonly PageFormName[] = PAGE_FORMS) =>
    ({ farmData: true, proposals: ['page_form'], pageForms }) as const;
type Part = 'machine' | 'grain' | 'planning' | 'rent' | 'farm' | 'product' | 'document' | 'diary';
const ask = (part: Part, args: Record<string, unknown>, pageForms?: readonly PageFormName[]) =>
    runTool(ctx, `propose_${part}_form`, JSON.stringify(args), access(pageForms));

const CONTRACT = (id: string, counterparty: string, commodity: string, key: string | null) =>
    ({ id, counterparty, commodity, key, season: { id: 's1', name: 'Реколта 2026' } });

beforeEach(() => {
    jest.clearAllMocks();
    mocks.assertModuleEnabled.mockResolvedValue(undefined);
    mocks.isFeatureEnabled.mockResolvedValue(true);
    mocks.listLogEntriesPaginated.mockResolvedValue({
        items: [
            // 22:30 UTC on the 9th is already the 10th in Bulgaria.
            { id: 'j1', title: 'Оглед на пшеницата', occurredAt: new Date('2026-12-09T22:30:00Z'), notes: 'частно' },
            { id: 'j2', title: 'Оглед на пшеницата', occurredAt: new Date('2026-11-02T08:00:00Z') },
        ],
        pageInfo: { hasNextPage: false },
    });
    mocks.listAssets.mockResolvedValue([
        { id: 'm1', name: 'Синият', manufacturer: 'New Holland', model: 'T7', serialNumber: null },
        { id: 'm2', name: 'Комбайн 1', manufacturer: 'Claas', model: 'Lexion', serialNumber: 'CL-1' },
        { id: 'm3', name: 'Комбайн 2', manufacturer: 'Claas', model: 'Tucano', serialNumber: 'CL-2' },
    ]);
    mocks.listAssignableUsers.mockResolvedValue([
        { id: 'user-2', name: 'Елена Тестова' },
        { id: 'user-3', name: 'Георги Примеров' },
        { id: 'user-4', name: 'Георги Образцов' },
    ]);
    mocks.listEvidence.mockResolvedValue([
        { id: 'd1', title: 'Протокол от анализ на почвата', content: 'частно' },
        { id: 'd2', title: 'Фактура семена' },
        { id: 'd3', title: 'Фактура торове' },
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
    mocks.listLandOwners.mockResolvedValue([
        { id: 'o1', fullName: 'Елена Тестова' },
        { id: 'o2', fullName: 'Георги Примеров' },
        { id: 'o3', fullName: 'Георги Образцов' },
    ]);
    mocks.listTenantLeases.mockResolvedValue([
        { id: 'e1', lessorName: 'Елена Тестова', documentRef: null, parcel: { id: 'p1', name: 'Парцел 1', location: { id: 'l1', name: 'Север' } } },
        { id: 'e2', lessorName: 'Георги Примеров', documentRef: 'А-7', parcel: { id: 'p2', name: 'Парцел 2', location: { id: 'l2', name: 'Юг' } } },
        { id: 'e3', lessorName: 'Георги Примеров', documentRef: 'А-8', parcel: { id: 'p3', name: 'Парцел 3', location: { id: 'l2', name: 'Юг' } } },
    ]);
    mocks.listUnits.mockResolvedValue([{ id: 'u1', key: 'kg', symbol: 'кг' }, { id: 'u2', key: 'l', symbol: 'л' }]);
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
    it.each<[string, Part, Record<string, unknown>, Record<string, unknown>]>([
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
        ['an expected yield', 'grain',
            { form: 'expected_yield', crop: 'пшеницата', kgPerDca: 550 },
            { form: 'expected_yield', commodity: 'Пшеница', kgPerDca: 550, web: '/grain/calculator' }],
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
        ['a lease, whose form asks for the parcel alone', 'rent',
            { form: 'lease', blockName: 'Юг', parcelNumber: '2', lessor: 'Елена Тестова', leaseKind: 'ARENDA', rent: 35, rentUnit: '€/дка', endDate: '2031-09-30' },
            {
                form: 'lease', chosenParcel: { id: 'p2', label: expect.stringContaining('2') }, lessorName: 'Елена Тестова',
                kind: 'ARENDA', rentAmount: 35, rentUnit: '€/дка', endDate: '2031-09-30', web: '/rent',
            }],
        ['a land owner', 'rent',
            { form: 'land_owner', name: 'Петър Измислен', phone: '0888 000 000' },
            { form: 'land_owner', fullName: 'Петър Измислен', phone: '0888 000 000', web: '/rent/owners' }],
        ['a property', 'rent',
            { form: 'land_property', cadastralId: '12345.67.89', areaDca: 12.4, parcelNumber: '1' },
            { form: 'land_property', cadastralId: '12345.67.89', areaDca: 12.4, chosenParcel: { id: 'p1', label: expect.stringContaining('1') }, web: '/rent/owners' }],
        ['a block', 'farm', { form: 'block', name: 'Изток' }, { form: 'block', name: 'Изток', web: '/locations' }],
        ['the farm\'s details', 'farm',
            { form: 'farm_details', farmName: 'ЗП Тест', areaDca: 1200, crops: 'пшеница, царевица' },
            { form: 'farm_details', producerName: 'ЗП Тест', sizeDca: 1200, grainProduced: 'пшеница, царевица', web: '/admin/farm-profile' }],
        ['a product, its unit found in the catalogue', 'product',
            { form: 'product', name: 'Карбамид', category: 'FERTILIZER', unit: 'kg', warnBelow: 500 },
            { form: 'product', name: 'Карбамид', category: 'FERTILIZER', chosenUnit: { id: 'u1', label: 'кг' }, reorderLevel: 500, web: '/inventory' }],
        ['an invitation', 'farm',
            { form: 'member_invite', email: 'driver@example.com', role: 'MECHANISATOR' },
            { form: 'member_invite', email: 'driver@example.com', role: 'MECHANISATOR', web: '/admin/members' }],
        ['the certificates of a member, who goes back by the words they were named with', 'farm',
            { form: 'member_certificates', member: 'Елена', applicatorCertificate: '123/2026' },
            { form: 'member_certificates', chosenMember: { id: 'user-2', label: 'Елена' }, applicatorCertNo: '123/2026', web: '/admin/members' }],
        ['a payment of rent, for the year it was said for', 'rent',
            { form: 'rent_payment', lease: 'Елена Тестова', rentYear: 2026, amount: 1250 },
            { form: 'rent_payment', chosenLease: { id: 'e1', label: 'Елена Тестова' }, seasonYear: 2026, amountPaid: 1250, web: '/rent' }],
        ['the words of the public page', 'farm',
            { form: 'public_page', publicName: 'Ферма Тест', slogan: 'Зърно от Дунава', oblast: 'Русе' },
            { form: 'public_page', displayName: 'Ферма Тест', tagline: 'Зърно от Дунава', oblast: 'Русе', web: '/admin/public-profile' }],
        ['an article', 'document',
            { form: 'article', title: 'Сеитба на пшеница', topic: 'Агротехника', contents: 'Сеем от 1 октомври.' },
            { form: 'article', title: 'Сеитба на пшеница', category: 'Агротехника', content: 'Сеем от 1 октомври.', web: '/knowledge' }],
        ['a notice to the beekeepers', 'document',
            { form: 'epord', day: '2026-12-29', fromHour: 19, toHour: 22, productName: 'Тест 5 ЕК', dose: 30, doseUnit: 'мл' },
            {
                form: 'epord', sprayDay: '2026-12-29', fromHour: 19, toHour: 22, productName: 'Тест 5 ЕК',
                dosePerDka: 30, doseUnit: 'мл', web: '/journal/epord',
            }],
    ])('%s carries only what was said, and the browser can read it', async (_what, part, args, draft) => {
        const out = await ask(part, args);
        expect(out.proposal).toEqual({ kind: 'page_form', draft });
        expect(readPageForm(out.proposal?.draft)).not.toBeNull();
    });
});

describe('correcting a saved one', () => {
    it.each<[string, Part, Record<string, unknown>, Record<string, unknown>]>([
        ['a silo', 'grain', { form: 'bin', correct: 'силоз 2', tonnes: 600 },
            { form: 'bin', record: { id: 'b2', label: 'Силоз 2' }, capacityTonnes: 600, web: '/grain/bins/b2' }],
        ['a yield by its block and crop', 'grain', { form: 'yield', correct: 'пшеница Север', moisturePct: 12 },
            { form: 'yield', record: { id: 'y1', label: 'Север, Пшеница, 10.07.2026' }, moisturePct: 12, web: '/grain/yield' }],
        ['a plan', 'planning', { form: 'crop_plan', correct: 'домати ранни', firstSowDate: '2027-04-10' },
            { form: 'crop_plan', record: { id: 'k1', label: 'Домати ранни' }, firstSowDate: '2027-04-10', web: '/planning/k1' }],
        ['a lease by its owner and parcel', 'rent', { form: 'lease', correct: 'Георги Примеров парцел 2', rent: 40 },
            { form: 'lease', record: { id: 'e2', label: 'Георги Примеров парцел 2' }, rentAmount: 40, web: '/rent' }],
        ['a land owner', 'rent', { form: 'land_owner', correct: 'Елена', phone: '0888 111 111' },
            { form: 'land_owner', record: { id: 'o1', label: 'Елена' }, phone: '0888 111 111', web: '/rent/owners' }],
        ['a diary entry, told from the other by its day in Bulgaria', 'diary', { form: 'diary_entry', correct: 'Оглед на пшеницата 10.12.2026', contents: 'Братене' },
            { form: 'diary_entry', record: { id: 'j1', label: 'Оглед на пшеницата, 10.12.2026' }, notes: 'Братене', web: '/journal/j1' }],
        ['a document, by the words it was named with', 'document', { form: 'evidence', correct: 'протокол от анализ', keepUntil: '2031-12-31' },
            { form: 'evidence', record: { id: 'd1', label: 'протокол от анализ' }, retentionUntil: '2031-12-31', web: '/evidence' }],
    ])('%s: the record and the changed value, nothing else', async (_what, part, args, draft) => {
        expect((await ask(part, args)).proposal).toEqual({ kind: 'page_form', draft });
    });

    it('asks what to change when only the record was named', async () => {
        const out = await ask('grain', { form: 'bin', correct: 'силоз 2' });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/what to change/);
    });

    it('a number is the whole number: parcel 2 is not parcel 12', async () => {
        const lease = (id: string, parcel: string) =>
            ({ id, lessorName: 'Георги Примеров', documentRef: null, parcel: { id, name: parcel, location: { id: 'l1', name: 'Север' } } });
        mocks.listTenantLeases.mockResolvedValue([lease('e12', '12'), lease('e2', '2')]);
        const { proposal } = await ask('rent', { form: 'lease', correct: 'Георги Примеров, парцел 2', rent: 40 });
        expect(proposal?.draft).toMatchObject({ record: { id: 'e2' } });
    });

    it('a saved lease keeps its parcel', async () => {
        const out = await ask('rent', { form: 'lease', correct: 'Елена', parcelNumber: '2', rent: 40 });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/keeps its parcelNumber/);
    });

    it('a service is only ever added', async () => {
        const out = await ask('machine', { form: 'service', correct: 'ремонта', cost: 10 });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/only adds/);
    });
});

describe('what is asked about instead of guessed', () => {
    it.each<[string, Part, Record<string, unknown>, RegExp]>([
        ['two machines of one name', 'machine', { form: 'service', machine: 'комбайн' }, /2 fit|which machine/],
        ['a machine the farm does not have', 'machine', { form: 'service', machine: 'хеликоптер' }, /No machine/],
        ['a delivery without its tonnes', 'grain', { form: 'delivery', contract: 'Д-14' }, /how many tonnes/],
        ['a crop the planning list does not have', 'planning', { form: 'variety', crop: 'ананас', name: 'x' }, /no such crop/],
        ['a value the form has no place for', 'grain', { form: 'bin', name: 'Силоз 4', moisturePct: 12 }, /no place for: moisturePct/],
        ['a value no such form takes', 'grain', { form: 'yield', crop: 'пшеница', tonnes: 5, moisturePct: 400 }, /does not take/],
        ['a lease without its parcel', 'rent', { form: 'lease', lessor: 'Елена Тестова' }, /which parcel/],
        ['a lease with only the block', 'rent', { form: 'lease', lessor: 'Елена Тестова', blockName: 'Юг' }, /which parcel in that block/],
        ['a product without its kind', 'product', { form: 'product', name: 'Нещо' }, /what kind of product/],
        ['an invitation without an address', 'farm', { form: 'member_invite', role: 'READER' }, /the email address/],
        ['a member whose name fits two', 'farm', { form: 'member_certificates', member: 'Георги', applicatorCertificate: '1' }, /More than one person/],
        ['two documents that fit', 'document', { form: 'evidence', correct: 'фактура', folder: 'Семена' }, /whole title/],
        ['a new document, which starts with its file', 'document', { form: 'evidence', title: 'Договор' }, /starts with its file/],
        ['the farm\'s details with nothing said', 'farm', { form: 'farm_details' }, /what to write/],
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

    it('two land owners of one name: no other name and no surname goes back', async () => {
        for (const args of [{ form: 'land_owner', correct: 'Георги', phone: '1' }, { form: 'lease', correct: 'Георги', rent: 5 }]) {
            const out = await ask('rent', args);
            expect(out.proposal).toBeNull();
            for (const name of ['Примеров', 'Образцов', 'Елена']) expect(out.content).not.toContain(name);
        }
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

    it('the farm\'s details are for its owner and administrators', async () => {
        const args = JSON.stringify({ form: 'farm_details', farmName: 'ЗП Тест' });
        const editor = await runTool(makeRequestContext('EDITOR'), 'propose_farm_form', args, access());
        expect(editor.proposal ?? null).toBeNull();
        expect(editor.content).toMatch(/administrator/);
        expect((await runTool(makeRequestContext('ADMIN'), 'propose_farm_form', args, access())).proposal).not.toBeNull();
    });

    it('the public page is prepared only where it exists, and only for administrators', async () => {
        const args = { form: 'public_page', slogan: 'Зърно от Дунава' };
        const editor = await runTool(makeRequestContext('EDITOR'), 'propose_farm_form', JSON.stringify(args), access());
        expect(editor.proposal ?? null).toBeNull();
        mocks.isFeatureEnabled.mockResolvedValue(false);
        const off = await ask('farm', args);
        expect(off.proposal ?? null).toBeNull();
        expect(off.content).toMatch(/not available/);
        expect(mocks.isFeatureEnabled).toHaveBeenCalledWith('social.public-profile', ctx.userId);
    });

    it('rent paid to each owner has a page of its own, so no payment is prepared', async () => {
        const lease = { id: 'e9', lessorName: 'Наследници Тест', documentRef: null, paidPerPerson: true, parcel: { id: 'p1', name: 'Парцел 1', location: { id: 'l1', name: 'Север' } } };
        mocks.listTenantLeases.mockResolvedValue([lease]);
        const out = await ask('rent', { form: 'rent_payment', lease: 'Наследници Тест', amount: 100 });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/Рента за година/);
    });

    it('a module that is off keeps its forms closed', async () => {
        mocks.assertModuleEnabled.mockRejectedValue(new Error('MODULE_DISABLED'));
        for (const [part, args] of [['grain', { form: 'bin', name: 'x' }], ['planning', { form: 'season', name: 'x' }], ['product', { form: 'product', name: 'x', category: 'OTHER' }]] as const) {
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
