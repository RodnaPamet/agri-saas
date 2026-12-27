/**
 * «Борса», insurance, «Оферти» and messages from a sentence (#3891).
 *
 * What is held: every one of them is only ever a filled form, the recipient is
 * the one the person named or nobody, a person's name never goes back to the
 * model, and nothing is prepared for a composer the app does not have.
 */
const mocks = {
    isFeatureEnabled: jest.fn<Promise<boolean>, unknown[]>(),
    isModuleAvailable: jest.fn<Promise<boolean>, unknown[]>(),
    listActiveListings: jest.fn<Promise<unknown>, unknown[]>(),
    listActivePromotions: jest.fn<Promise<unknown>, unknown[]>(),
    listChannels: jest.fn<Promise<unknown>, unknown[]>(),
    listExchangeThreads: jest.fn<Promise<unknown>, unknown[]>(),
    listInbox: jest.fn<Promise<unknown>, unknown[]>(),
    listParcelPlaceOptions: jest.fn<Promise<unknown>, unknown[]>(),
};
/** The real module, with the named reads answered here. */
const withMocks = (path: string, ...names: (keyof typeof mocks)[]) => ({
    ...(jest.requireActual(path) as object),
    ...Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => mocks[n](...a)])),
});
jest.mock('@/app-layer/usecases/channels', () => withMocks('@/app-layer/usecases/channels', 'listChannels'));
jest.mock('@/app-layer/usecases/exchange', () => withMocks('@/app-layer/usecases/exchange', 'listActiveListings'));
jest.mock('@/app-layer/usecases/exchange-messaging', () =>
    withMocks('@/app-layer/usecases/exchange-messaging', 'listExchangeThreads'));
jest.mock('@/app-layer/usecases/inbox', () => withMocks('@/app-layer/usecases/inbox', 'listInbox'));
jest.mock('@/app-layer/usecases/modules', () => withMocks('@/app-layer/usecases/modules', 'isModuleAvailable'));
jest.mock('@/app-layer/usecases/parcel', () => withMocks('@/app-layer/usecases/parcel', 'listParcelPlaceOptions'));
jest.mock('@/app-layer/usecases/promotions', () => withMocks('@/app-layer/usecases/promotions', 'listActivePromotions'));
jest.mock('@/lib/feature-flags', () => withMocks('@/lib/feature-flags', 'isFeatureEnabled'));

import { MESSAGE_TARGETS, PROPOSAL_KINDS, type MessageTarget } from '@/app-layer/ai/assistant/propose';
import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' });
const ask = (tool: string, args: Record<string, unknown>, messages: readonly MessageTarget[] = MESSAGE_TARGETS) =>
    runTool(ctx, tool, JSON.stringify(args), { farmData: true, proposals: PROPOSAL_KINDS, messages });
const write = (args: Record<string, unknown>, messages?: readonly MessageTarget[]) =>
    ask('propose_message', { text: 'Още ли е свободно?', ...args }, messages);

const LISTING = (id: string, commodity: string, tonnes: number, seller: string, sellerTenantId = 't2') => ({
    id, side: 'SELL', kind: 'CULTURE', commodity, quantityTonnes: tonnes, pricePerTonne: null, priceCurrency: 'EUR',
    regionCode: 'BG-15', regionName: 'Плевен', lat: null, lon: null, description: null, publishAsFarm: false, farm: null,
    sellerDisplayName: seller, sellerTenantId, status: 'ACTIVE', createdAt: new Date(0), expiresAt: null,
});
const THREAD = (id: string, listingCommodity: string, closed = false) => ({
    id, listingCommodity, listingQuantityTonnes: '25', listingRegionName: 'Плевен', sellerDisplayName: 'Агро Тестов', closed,
});
const CHANNEL = (id: string, nameBg: string, over = {}) => ({ id, nameBg, nameEn: id, name: nameBg, joined: true, banned: false, ...over });
const P = (id: string, name: string, cropType: string) => ({
    id, name, displayName: null, cadastralId: null, cropType, locationId: 'north', locationName: 'Север',
});

beforeEach(() => {
    for (const m of Object.values(mocks)) m.mockReset();
    mocks.isFeatureEnabled.mockResolvedValue(true);
    mocks.isModuleAvailable.mockResolvedValue(true);
    mocks.listActiveListings.mockResolvedValue({
        rows: [LISTING('l1', 'wheat', 20, 'Агро Тестов'), LISTING('l2', 'wheat', 80, 'Елена Пробна'), LISTING('mine', 'wheat', 5, 'Аз', 't1')],
        nextCursor: null,
    });
    mocks.listActivePromotions.mockResolvedValue([
        { id: 'o1', company: 'Семена Тест', title: 'Царевица 2027' }, { id: 'o2', company: 'Тор Проба', title: 'Селитра' },
    ]);
    mocks.listChannels.mockResolvedValue([CHANNEL('c1', 'Пшеница'), CHANNEL('c2', 'Лозя', { joined: false }), CHANNEL('c3', 'Пчели', { banned: true })]);
    mocks.listExchangeThreads.mockResolvedValue({ threads: [THREAD('t1', 'maize'), THREAD('t2', 'wheat', true)], nextCursor: null });
    mocks.listInbox.mockResolvedValue({
        items: [
            { source: 'dm', id: 'd1', counterparty: { displayName: 'Елена Тестова', farmName: 'Поле Проба' } },
            { source: 'dm', id: 'd2', counterparty: { displayName: 'Елена Пробна', farmName: null } },
            { source: 'dm', id: 'd3', counterparty: null },
            { source: 'exchange', id: 't1' },
        ],
        nextCursor: null,
    });
    mocks.listParcelPlaceOptions.mockResolvedValue([P('p1', 'Парцел 1', 'Wheat'), P('p2', 'Парцел 2', 'Wheat')]);
});

describe('a listing', () => {
    it('is filled from the words: crop, region and the day it ends', async () => {
        const { proposal } = await ask('propose_listing', {
            side: 'SELL', commodity: 'пшеница', quantityTonnes: 20, pricePerTonne: 210, region: 'област Плевен', expiresOn: '2027-01-31',
        });
        expect(proposal).toEqual({
            kind: 'listing',
            draft: { side: 'SELL', commodity: 'wheat', quantityTonnes: 20, pricePerTonne: 210, regionCode: 'BG-15', expiresOn: '2027-01-31' },
        });
    });

    it.each([
        ['how much', { side: 'SELL', commodity: 'пшеница' }, /quantity in tonnes/],
        ['a crop «Борса» does not have', { side: 'SELL', commodity: 'ананас', quantityTonnes: 2 }, /ананас/],
        ['a region that is not one', { side: 'BUY', commodity: 'пшеница', quantityTonnes: 2, region: 'Атлантида' }, /Атлантида/],
    ])('asks about %s instead of guessing', async (_what, args, says) => {
        const out = await ask('propose_listing', args);
        expect(out).toMatchObject({ ok: true, proposal: null });
        expect(out.content).toMatch(says);
    });

    it.each([
        ['a contact', { sellerContact: '0888 000 000' }],
        ['publishing under the farm’s name', { publishAsFarm: true }],
    ])('%s is the person’s to add on the form', async (_what, extra) => {
        const out = await ask('propose_listing', { side: 'SELL', commodity: 'пшеница', quantityTonnes: 2, ...extra });
        expect(out).toMatchObject({ ok: false, proposal: null });
    });
});

describe('insurance and offers', () => {
    it('the field that was named, and the product of its crop', async () => {
        const { proposal } = await ask('propose_insurance_request', { blockName: 'Север', parcelNumber: '1' });
        expect(proposal?.draft).toMatchObject({ chosenParcel: { id: 'p1' }, productKey: expect.any(String) });
    });

    it('a risk that was said goes on the crop of the field, or is asked about', async () => {
        const { proposal } = await ask('propose_insurance_request', { blockName: 'Север', parcelNumber: '1', covers: ['storm'] });
        expect(proposal?.draft).toMatchObject({ productKey: expect.any(String), covers: ['storm'] });
        const dry = await ask('propose_insurance_request', {
            blockName: 'Север', parcelNumber: '1', productKey: 'sunflower', covers: ['drought'],
        });
        expect(dry.proposal).toBeNull();
        expect(dry.content).toMatch(/hail always/);
    });

    it('a field that is not there is asked about', async () => {
        const out = await ask('propose_insurance_request', { parcelNumber: '99', message: 'Колко струва?' });
        expect(out.proposal).toBeNull();
        expect(out.content).toMatch(/99/);
    });

    it('the offer by its company, and never the consent', async () => {
        const { proposal } = await ask('propose_offer_request', { offerName: 'семена тест', message: 'Колко струва?' });
        expect(proposal).toEqual({
            kind: 'offer_request', draft: { chosenOffer: { id: 'o1', said: 'семена тест' }, message: 'Колко струва?' },
        });
        expect(await ask('propose_offer_request', { offerName: 'Тор', message: 'x', consent: true })).toMatchObject({ ok: false });
    });

    it('two offers, or none, are asked about', async () => {
        expect((await ask('propose_offer_request', { offerName: 'е' })).content).toMatch(/2 fit/);
        expect((await ask('propose_offer_request', { offerName: 'трактори' })).content).toMatch(/No offer/);
    });
});

describe('a message', () => {
    it.each<[MessageTarget, Record<string, unknown>, string]>([
        ['listing', { crop: 'пшеница', recipient: 'Елена' }, 'l2'],
        ['thread', { crop: 'царевица' }, 't1'],
        ['conversation', { recipient: 'Елена Тестова' }, 'd1'],
        ['conversation', { recipient: 'Поле Проба' }, 'd1'],
        ['channel', { recipient: 'пшеница' }, 'c1'],
    ])('%s: %j', async (target, args, id) => {
        const { proposal } = await write({ target, ...args });
        expect(proposal).toMatchObject({ kind: 'message', draft: { target, text: 'Още ли е свободно?', recipient: { id } } });
    });

    it.each<[string, Record<string, unknown>, RegExp]>([
        ['two people of one name', { target: 'conversation', recipient: 'Елена' }, /2 fit/],
        ['somebody they never wrote with', { target: 'conversation', recipient: 'Мария' }, /no conversation/i],
        ['two listings', { target: 'listing', crop: 'пшеница' }, /20 т.*80 т/],
        ['a conversation that is closed', { target: 'thread', crop: 'пшеница' }, /no open conversation/i],
        ['a channel not joined', { target: 'channel', recipient: 'Лозя' }, /has not joined/],
        ['a channel they are banned from', { target: 'channel', recipient: 'Пчели' }, /has not joined/],
        ['nobody', { target: 'conversation' }, /whom the message is for/],
    ])('%s: nothing is prepared, and no name comes back', async (_what, args, says) => {
        const out = await write(args);
        expect(out).toMatchObject({ ok: true, proposal: null });
        expect(out.content).toMatch(says);
        expect(out.content).not.toMatch(/Тестова|Пробна|Тестов/);
    });

    it('nothing is read for what is switched off', async () => {
        mocks.isFeatureEnabled.mockResolvedValue(false);
        mocks.isModuleAvailable.mockResolvedValue(false);
        for (const target of ['conversation', 'channel', 'listing'] as const) {
            expect((await write({ target, recipient: 'Елена' })).proposal).toBeNull();
        }
        for (const read of ['listInbox', 'listChannels', 'listActiveListings'] as const) expect(mocks[read]).not.toHaveBeenCalled();
    });

    it('is offered only for the composers this app has', async () => {
        const targets = (messages?: readonly MessageTarget[]) => {
            const def = toolDefs({ farmData: true, proposals: PROPOSAL_KINDS, messages }).find((d) => d.name === 'propose_message');
            return def && (def.parameters as { properties: { target: { enum: string[] } } }).properties.target.enum;
        };
        expect(targets(['channel'])).toEqual(['channel']);
        expect(targets([])).toBeUndefined();
        expect(targets()).toBeUndefined();
        expect((await write({ target: 'conversation', recipient: 'Елена Тестова' }, ['channel'])).proposal).toBeNull();
        expect(mocks.listInbox).not.toHaveBeenCalled();
    });

    it.each([['an id', { threadId: 't1' }], ['a price nobody asked for', { offeredPrice: 5 }]])('refuses %s', async (_what, extra) => {
        expect(await write({ target: 'thread', crop: 'царевица', ...extra })).toMatchObject({ ok: false, proposal: null });
    });
});
