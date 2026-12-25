/**
 * `open_screen` — agri-saas #3897.
 *
 * What must hold: the address and the id come from the action list and the
 * farm's own rows, never from the model; a page the person may not open is
 * refused here, with a reason; and nobody is moved without having asked.
 */
type Any = (...a: unknown[]) => unknown;
const locations = jest.fn();
const entries = jest.fn();
const parcels = jest.fn();
const search = jest.fn();
const bins = jest.fn();
const plans = jest.fn();
const books = jest.fn();
const channels = jest.fn();
const promotionsVisible = jest.fn();
const moduleAvailable = jest.fn();
const featureEnabled = jest.fn();
const platformFarm = jest.fn();
const via = (fn: jest.Mock): Any => (...a) => fn(...a);

jest.mock('@/app-layer/usecases/location', () => ({ listLocationsPaginated: via(locations) }));
jest.mock('@/app-layer/usecases/journal', () => ({ listLogEntriesPaginated: via(entries) }));
jest.mock('@/app-layer/usecases/parcel', () => ({ listParcelPlaceOptions: via(parcels) }));
jest.mock('@/app-layer/usecases/search', () => ({ getUnifiedSearch: via(search) }));
jest.mock('@/app-layer/usecases/grain-bin', () => ({ listBins: via(bins) }));
jest.mock('@/app-layer/usecases/crop-planning', () => ({ listCropPlans: via(plans) }));
jest.mock('@/app-layer/usecases/library', () => ({ listBooks: via(books) }));
jest.mock('@/app-layer/usecases/channels', () => ({ listChannels: via(channels) }));
jest.mock('@/app-layer/usecases/promotions', () => ({ hasVisiblePromotions: via(promotionsVisible) }));
jest.mock('@/app-layer/usecases/modules', () => ({
    isModuleAvailable: via(moduleAvailable),
    assertModuleEnabled: jest.fn(),
}));
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: via(featureEnabled),
    assertFeatureEnabled: jest.fn(),
}));
jest.mock('@/lib/auth/platform-support', () => ({
    ...jest.requireActual('@/lib/auth/platform-support'),
    isPlatformTenant: via(platformFarm),
}));

import { openScreen, OpenScreenArgs, screensToName } from '@/app-layer/ai/assistant/open-screen';
import { screenClient } from '@/app-layer/ai/assistant/openable-screens';
import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { ASSISTANT_SCREENS, screenAction } from '@/lib/assistant/screens';

import { makeRequestContext } from '../../helpers/make-context';

const admin = makeRequestContext('ADMIN', { userId: 'u1', tenantId: 't1' });
const editor = makeRequestContext('EDITOR', { userId: 'u2', tenantId: 't1' });
const FARM = { farmData: true };

const go = (args: Record<string, unknown>, ctx = admin, access = FARM) =>
    openScreen(ctx, OpenScreenArgs.parse(args), access);

const entry = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    type: 'INPUT_APPLICATION',
    title: 'Пръскане',
    operationParcel: { parcel: { name: 'Парцел 7' } },
    treatment: { occurredOn: '2026-11-12', productName: 'Карате Зеон', blockNames: ['Север'], ...over },
});

beforeEach(() => {
    jest.clearAllMocks();
    for (const fn of [promotionsVisible, moduleAvailable, featureEnabled]) fn.mockResolvedValue(true);
    platformFarm.mockReturnValue(false);
    locations.mockResolvedValue({ items: [{ id: 'loc1', name: 'Север' }, { id: 'loc2', name: 'Северозапад' }] });
    parcels.mockResolvedValue([
        { id: 'p1', name: '12345.6.7', displayName: 'Край реката', cadastralId: '12345.6.7', locationName: 'Север' },
    ]);
    entries.mockResolvedValue({ items: [entry('e2'), entry('e1', { occurredOn: '2026-10-02' })] });
    search.mockResolvedValue({ hits: [{ id: 'x1', type: 'task', title: 'Сеитба' }] });
    bins.mockResolvedValue([{ id: 'b1', name: 'Силоз 1' }]);
    plans.mockResolvedValue([{ id: 'c1', name: 'Есен 2026' }]);
    books.mockResolvedValue([{ slug: 'sun-tzu', title: 'Изкуството на войната', author: 'Сун Дзъ' }]);
    channels.mockResolvedValue([{ id: 'ch1', nameBg: 'Зърно', nameEn: 'Grain' }]);
});

describe('every screen of the list', () => {
    it('opens at its own page, with nothing left to fill in', async () => {
        platformFarm.mockReturnValue(true);
        const plain = ASSISTANT_SCREENS.filter((screen) => !screen.record);
        expect(plain.length).toBeGreaterThan(50);
        for (const screen of plain) {
            const { open } = await go({ screen: screen.key });
            const template = screenAction(screen.key).web as string;
            expect(open).toMatchObject({ key: screen.key, mode: 'now' });
            expect(open?.web).not.toMatch(/[[\]]/);
            expect(`${open?.outsideFarm ? '' : '/t/[tenantSlug]'}${open?.web}`.replace(/\/$/, '')).toBe(template);
        }
    });

    it('opens a record with the id its own list returned', async () => {
        const said: Record<string, [string, string]> = {
            block: ['север', '/locations/loc1'],
            parcel: ['край реката', '/parcels/p1'],
            bin: ['силоз 1', '/grain/bins/b1'],
            crop_plan: ['есен 2026', '/planning/c1'],
            book: ['сун дзъ', '/library/sun-tzu'],
            channel: ['зърно', '/channels/ch1'],
            task: ['сеитба', '/farm-tasks/x1'],
            machine: ['трактор', '/assets/x1'],
            article: ['ръжда', '/knowledge/x1'],
            diary_entry: ['карате', '/journal/e2'],
        };
        const records = ASSISTANT_SCREENS.filter((screen) => screen.record);
        expect(new Set(records.map((screen) => screen.record?.kind))).toEqual(new Set(Object.keys(said)));
        for (const screen of records) {
            const kind = screen.record?.kind as string;
            const [name, web] = said[kind] as [string, string];
            if (kind === 'machine') search.mockResolvedValue({ hits: [{ id: 'x1', type: 'asset', title: 'Трактор' }] });
            if (kind === 'article') search.mockResolvedValue({ hits: [{ id: 'x1', type: 'knowledge', title: 'Ръжда' }] });
            if (kind === 'diary_entry') entries.mockResolvedValue({ items: [entry('e2')] });
            const { open } = await go({ screen: screen.key, name });
            expect({ kind, web: open?.web, mode: open?.mode }).toEqual({ kind, web, mode: 'now' });
        }
    });
});

describe('finding one record', () => {
    it('several matches are choices, and none opens by itself', async () => {
        const r = await go({ screen: 'map.open-block', name: 'севе' });
        expect(r.open).toBeUndefined();
        expect(r.choices?.map((c) => [c.web, c.mode])).toEqual([
            ['/locations/loc1', 'tap'],
            ['/locations/loc2', 'tap'],
        ]);
    });

    it('no match opens the list and says so', async () => {
        const r = await go({ screen: 'map.open-block', name: 'Юг' });
        expect(r.open?.web).toBe('/locations');
        expect(r.note).toMatch(/not found/);
    });

    it('«последното пръскане» is the newest entry of that kind', async () => {
        const r = await go({
            screen: 'diary.open-one',
            latest: true,
            filters: { recordType: 'INPUT_APPLICATION', from: '2026-10-01', to: '2026-11-30' },
        });
        expect(r.open).toMatchObject({ web: '/journal/e2', id: 'e2', params: {} });
        expect(r.open?.label).toContain('Карате Зеон, Север, 12.11.2026');
        const filters = entries.mock.calls[0][1].filters;
        expect(filters.type).toEqual(['INPUT_APPLICATION']);
        // Whole farm days: the last one is included to its end.
        expect(filters.occurredFrom).toBe('2026-09-30T21:00:00.000Z');
        expect(filters.occurredTo).toBe('2026-11-30T21:59:59.999Z');
    });

    it('without the second AI switch no record of the farm is looked up', async () => {
        const r = await go({ screen: 'map.open-block', name: 'Север' }, admin, { farmData: false });
        expect(r.open?.web).toBe('/locations');
        expect(locations).not.toHaveBeenCalled();
        const book = await go({ screen: 'knowledge.library-book', name: 'Сун Дзъ' }, admin, { farmData: false });
        expect(book.open).toMatchObject({ web: '/library/sun-tzu', outsideFarm: true });
    });
});

describe('filters', () => {
    it('go to the page by its own names, and to the label in Bulgarian', async () => {
        const r = await go({
            screen: 'diary.open',
            filters: { recordType: 'INPUT_APPLICATION', recordStatus: 'DONE', crop: 'пшеница' },
        });
        const query = new URLSearchParams(r.open?.web.split('?')[1]);
        expect(Object.fromEntries(query)).toEqual({ type: 'INPUT_APPLICATION', status: 'DONE', crop: 'Wheat' });
        expect(r.open?.label).toMatch(/^[^:]+: .*[Пп]шеница/);
        expect(r.note).toBeUndefined();
    });

    it('a period may be open at one end, and a reversed one is put right', async () => {
        const period = async (filters: object) =>
            new URLSearchParams((await go({ screen: 'grain.costs', filters })).open?.web.split('?')[1]).get('incurredOn');
        expect(await period({ from: '2026-10-01' })).toBe('2026-10-01|');
        expect(await period({ from: '2026-10-31', to: '2026-10-01' })).toBe('2026-10-01|2026-10-31');
    });

    it('the exchange takes the crop and the region by their codes', async () => {
        const r = await go({ screen: 'market.exchange', filters: { side: 'SELL', crop: 'царевица', region: 'Добрич' } });
        expect(Object.fromEntries(new URLSearchParams(r.open?.web.split('?')[1]))).toMatchObject({
            side: 'SELL',
            commodity: r.open?.params.crop,
            region: r.open?.params.region,
        });
        expect(r.open?.label).toContain('Добрич');
    });

    it('what the screen cannot filter by is reported, never dropped quietly', async () => {
        const r = await go({ screen: 'tasks.open', filters: { due: 'overdue', crop: 'пшеница' } });
        expect(r.open?.web).toBe('/farm-tasks?due=overdue');
        expect(r.note).toContain('crop');
        const unknown = await go({ screen: 'market.exchange', filters: { region: 'Атлантида' } });
        expect(unknown.open?.web).toBe('/exchange');
        expect(unknown.note).toContain('region');
    });

    it('a crop in a block opens the tab that filters by it, and is reported for another tab', async () => {
        const block = (filters: object) => go({ screen: 'map.open-block', name: 'Север', filters });
        const one = await block({ crop: 'пшеница' });
        expect(one.open?.web).toBe('/locations/loc1?crop=Wheat&tab=overview');
        expect(one.note).toBeUndefined();
        // What the phone reads is what was said, and no more.
        expect(Object.keys(one.open?.params ?? {})).toEqual(['crop']);
        const map = await block({ crop: 'пшеница', tab: 'map' });
        expect(map.open?.web).toBe('/locations/loc1?tab=map');
        expect(map.note).toContain('crop');
    });

    it('refuses a day the calendar does not have, a path and an unknown field', () => {
        for (const bad of [
            { screen: 'grain.costs', filters: { from: '2026-02-31' } },
            { screen: 'grain.costs', path: '/admin' },
            { screen: 'grain.costs', filters: { id: 'x' } },
        ]) {
            expect(OpenScreenArgs.safeParse(bad).success).toBe(false);
        }
    });
});

describe('a page the person may not open', () => {
    const first = (need: string) => ASSISTANT_SCREENS.find((s) => s.need === need)?.key as string;

    it('an administrator page says it is for administrators', async () => {
        const r = await go({ screen: first('admin') }, editor);
        expect(r).toEqual({ note: expect.stringMatching(/administrator/) });
        expect((await go({ screen: first('admin') })).open).toBeDefined();
    });

    it('a role without the right to manage the farm opens no billing and no ledger check', async () => {
        const app = admin.appPermissions;
        const viewer = { ...admin, appPermissions: { ...app, admin: { ...app.admin, manage: false } } } as typeof admin;
        for (const screen of ['farm.billing', 'farm.stock-ledger-check']) {
            expect(await go({ screen }, viewer)).toEqual({ note: expect.stringMatching(/administrator/) });
            expect((await go({ screen })).open).toBeDefined();
        }
        const shut = { ...admin, appPermissions: { ...app, admin: { ...app.admin, view: false } } } as typeof admin;
        expect((await go({ screen: first('admin') }, shut)).open).toBeUndefined();
    });

    it('a module that is off, a flag that is off and no offers each stop it', async () => {
        moduleAvailable.mockResolvedValue(false);
        expect((await go({ screen: 'diary.open' })).open).toBeUndefined();
        featureEnabled.mockResolvedValue(false);
        for (const need of ['channels', 'library', 'referrals', 'public_page', 'scim', 'company_sign_in']) {
            expect((await go({ screen: first(need) })).open).toBeUndefined();
        }
        promotionsVisible.mockResolvedValue(false);
        expect((await go({ screen: first('promotions') })).open).toBeUndefined();
    });

    it('Agrent\'s own pages do not exist for another farm', async () => {
        expect(screensToName(admin).some((s) => s.need === 'operator')).toBe(false);
        expect((await go({ screen: first('operator') })).open).toBeUndefined();
        platformFarm.mockReturnValue(true);
        expect(screensToName(admin).some((s) => s.need === 'operator')).toBe(true);
    });
});

describe('the tool', () => {
    const access = { farmData: true, screens: screensToName(admin) };
    const run = (args: object, a: Parameters<typeof runTool>[3] = access, ctx = admin) =>
        runTool(ctx, 'open_screen', JSON.stringify(args), a);

    it('is offered only to an app that said it opens screens', async () => {
        expect(screenClient('web')).toBe('web');
        for (const other of [null, '', '7', 'ios', 'web2']) expect(screenClient(other)).toBeNull();
        // A phone names the screens it has. A key from a newer app is ignored.
        expect(screenClient('diary.open, tasks.open-one,later.page')).toEqual(
            new Set(['diary.open', 'tasks.open-one']),
        );
        expect(toolDefs({ farmData: true }).some((d) => d.name === 'open_screen')).toBe(false);
        expect(toolDefs(access).some((d) => d.name === 'open_screen')).toBe(true);
        expect(await run({ screen: 'diary.open' }, { farmData: true })).toMatchObject({ ok: false });
    });

    it('a screen the phone does not have is answered, never opened', async () => {
        const phone = { ...access, opens: new Set(['diary.open', 'map.open', 'tasks.open', 'tasks.open-one']) };
        // The model is still told that it exists, so it can say where it is.
        expect(JSON.stringify(toolDefs(phone))).toContain('grain.contracts');
        const contracts = await run({ screen: 'grain.contracts' }, phone);
        expect(contracts.open).toBeUndefined();
        expect(contracts.content).toContain('app.agrent.bg');
        // The list is there though the record's own page is not.
        const block = await run({ screen: 'map.open-block', name: 'Северозапад' }, phone);
        expect(block.open).toMatchObject({ key: 'map.open' });
        expect(block.choices).toBeUndefined();
        // Neither is.
        const machine = await run({ screen: 'machines.open-one', name: 'John Deere' }, phone);
        expect(machine.open).toBeUndefined();
        expect(machine.content).toContain('app.agrent.bg');
    });

    it('gives the model the label and never the address or the id', async () => {
        const out = await run({ screen: 'map.open-block', name: 'Северозапад' });
        expect(out.open).toMatchObject({ web: '/locations/loc2', id: 'loc2' });
        expect(out.content).toContain('Северозапад');
        expect(out.content).not.toMatch(/loc2|\/locations/);
    });

    it('a suggestion is a button', async () => {
        expect((await run({ screen: 'diary.open', suggestion: true })).open?.mode).toBe('tap');
    });

    it('is refused to an API key, which has no screen', async () => {
        const out = await run({ screen: 'diary.open' }, access, { ...admin, apiKeyId: 'k1' } as typeof admin);
        expect(out).toMatchObject({ ok: false });
        expect(out.open).toBeUndefined();
    });

    it('its description stays small enough to send with every question', () => {
        const def = toolDefs(access).find((d) => d.name === 'open_screen');
        expect(JSON.stringify(def).length).toBeLessThan(12_000);
    });
});
