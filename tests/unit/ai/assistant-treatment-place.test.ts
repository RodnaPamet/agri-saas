/**
 * The field from what the farmer said, and the tool that asks until the record
 * is complete — agri-saas#3162, owner ruling 2026-11-17.
 */
const listParcelPlaceOptions = jest.fn<Promise<unknown[]>, unknown[]>();
const assertModuleEnabled = jest.fn<Promise<void>, unknown[]>();
const checkSprayInRegister = jest.fn();
jest.mock('@/app-layer/usecases/register-check', () => ({ checkSprayInRegister: (...a: unknown[]) => checkSprayInRegister(...a) }));
const unusualDose = jest.fn();
jest.mock('@/app-layer/usecases/usual-dose', () => ({ unusualDose: (...a: unknown[]) => unusualDose(...a) }));
jest.mock('@/app-layer/usecases/parcel', () => ({
    ...(jest.requireActual('@/app-layer/usecases/parcel') as object),
    listParcelPlaceOptions: (...a: unknown[]) => listParcelPlaceOptions(...a),
    listTenantCropTotals: async () => [{ cropType: 'Canola' }, { cropType: 'Wheat' }, { cropType: 'Лимец' }],
}));
jest.mock('@/app-layer/usecases/modules', () => ({
    ...(jest.requireActual('@/app-layer/usecases/modules') as object),
    assertModuleEnabled: (...a: unknown[]) => assertModuleEnabled(...a),
}));

import { fold, resolveAgainst } from '@/app-layer/ai/assistant/place';
import { runTool } from '@/app-layer/ai/assistant/tools';
/** The second AI switch on: these suites test what the tools do once allowed. */
const FULL_TOOL_ACCESS = { farmData: true } as const;
import { makeRequestContext } from '../../helpers/make-context';

const P = (id: string, name: string, locationName: string, extra: Record<string, unknown> = {}) => ({
    id, name, displayName: null, cadastralId: null, cropType: null, locationId: `loc_${locationName}`, locationName, ...extra,
});
const FARM = [
    P('p1', 'Парцел 1', 'Север', { cropType: 'Wheat', cadastralId: '12345.67.89' }),
    P('p2', 'Парцел 2', 'Север', { cropType: 'Wheat' }),
    P('p3', 'Парцел 3', 'Юг', { cropType: 'Canola' }),
    P('p4', 'Парцел 4', 'Северозапад', { cropType: 'Sunflower' }),
];

describe('resolveAgainst', () => {
    it('a block by its exact name takes every parcel in it — «блок» and quotes ignored', () => {
        const r = resolveAgainst(FARM as never, { block: 'блок «Север»' });
        expect(r.parcels.map((p) => p.id)).toEqual(['p1', 'p2']);
        expect(r.parcels[0]?.label).toBe('Север · Парцел 1');
        expect(r.unresolved).toEqual([]);
    });

    it('a partial name matching two blocks is a QUESTION with the candidates', () => {
        const farm = [...FARM, P('p5', 'Парцел 5', 'Североизток')];
        const many = resolveAgainst(farm as never, { block: 'северо' });
        expect(many.parcels).toEqual([]);
        expect([...(many.unresolved[0]?.candidates ?? [])].sort()).toEqual(['Северозапад', 'Североизток']);
        // Control: a partial name matching ONE block resolves.
        expect(resolveAgainst(FARM as never, { block: 'северо' }).parcels.map((p) => p.id)).toEqual(['p4']);
        // And an exact name wins over the blocks that merely contain it.
        expect(resolveAgainst(farm as never, { block: 'Север' }).parcels.map((p) => p.id)).toEqual(['p1', 'p2']);
    });

    describe('a parcel said for a block, and a parcel OF a block (#3904)', () => {
        const at = (id: string, name: string, block: string) => ({ ...FARM[0], id, name, displayName: null, cadastralId: null, locationId: block, locationName: block });
        const NAMED = [
            at('s1', 'Север 1', 'Север'), at('s2', 'Север 2', 'Север'), at('s12', 'Север 12', 'Север'), at('sg', 'Голямата', 'Север'),
            at('y1', 'Юг 1', 'Юг'), at('yg', 'Голямата', 'Юг'),
        ];
        const ids = (words: object) => resolveAgainst(NAMED as never, words).parcels.map((p) => p.id);

        it('takes the one parcel, and not its block', () => {
            expect(ids({ block: 'Юг 1' })).toEqual(['y1']);
            expect(ids({ block: 'Юг' })).toEqual(['y1', 'yg']);
        });

        it('asks which, by the block, when two parcels have the name', () => {
            expect(resolveAgainst(NAMED as never, { block: 'Голямата' })).toEqual({
                parcels: [], unresolved: [{ said: 'Голямата', candidates: ['Север · Голямата', 'Юг · Голямата'] }],
            });
        });

        it('«парцел 2 в Север» is that parcel alone, never the whole block', () => {
            expect(ids({ block: 'Север', parcels: ['2'] })).toEqual(['s2']);
            expect(ids({ block: 'Север', parcels: ['Север 2', '1'] })).toEqual(['s2', 's1']);
            expect(ids({ block: 'Юг', parcels: ['Голямата'] })).toEqual(['yg']);
        });

        it('a village is every parcel in its land, by its whole name only', () => {
            const LAND = NAMED.map((o) => ({ ...o, landDistrict: o.id.startsWith('s') ? 'Дерманци (20688)' : null }));
            const of = (words: object) => resolveAgainst(LAND as never, words);
            for (const block of ['Дерманци', 'дерманци', 'землище Дерманци', 'с. Дерманци']) {
                expect(of({ block }).parcels.map((p) => p.id)).toEqual(['s1', 's2', 's12', 'sg']);
            }
            // With one of its parcels said, and a part of the name.
            expect(of({ block: 'Дерман' })).toEqual({ parcels: [], unresolved: [{ said: 'Дерман', candidates: [] }] });
            // A block or a parcel of the same name comes first.
            expect(of({ block: 'Юг 1' }).parcels.map((p) => p.id)).toEqual(['y1']);
        });

        it('a block beside parcels of another block stays a place of its own', () => {
            expect(ids({ block: 'Юг', parcels: ['Север 2'] })).toEqual(['y1', 'yg', 's2']);
        });
    });

    it('a cadastral number, with or without spaces, is one parcel', () => {
        expect(resolveAgainst(FARM as never, { parcels: ['имот 12345. 67.89'] }).parcels.map((p) => p.id)).toEqual(['p1']);
        expect(resolveAgainst(FARM as never, { parcels: ['Парцел 3'] }).parcels.map((p) => p.id)).toEqual(['p3']);
    });

    it('a number matching nothing is unresolved, never guessed', () => {
        const r = resolveAgainst(FARM as never, { parcels: ['99999.1.1'] });
        expect(r.parcels).toEqual([]);
        expect(r.unresolved).toEqual([{ said: '99999.1.1', candidates: [] }]);
    });

    it('a crop said in Bulgarian finds the parcels stored in English, Canola as рапица', () => {
        expect(resolveAgainst(FARM as never, { crop: 'пшеница' }).parcels.map((p) => p.id)).toEqual(['p1', 'p2']);
        expect(resolveAgainst(FARM as never, { crop: 'рапица' }).parcels.map((p) => p.id)).toEqual(['p3']);
        const none = resolveAgainst(FARM as never, { crop: 'царевица' });
        expect(none.parcels).toEqual([]);
        expect(none.unresolved[0]?.candidates).toEqual(['Wheat', 'Canola', 'Sunflower']);
    });

    it('the farmer\'s nickname finds the parcel, and labels it beside its number (#3169)', () => {
        const farm = [...FARM, P('p6', '20688.13', 'Изток', { displayName: 'Нивата до реката', cropType: 'Maize' })];
        const r = resolveAgainst(farm as never, { parcels: ['нивата до реката'] });
        expect(r.parcels).toEqual([{ id: 'p6', label: 'Изток · Нивата до реката (20688.13)', crop: 'Maize' }]);
        // The field number still answers, and a part of the nickname too.
        expect(resolveAgainst(farm as never, { parcels: ['20688.13'] }).parcels.map((p) => p.id)).toEqual(['p6']);
        expect(resolveAgainst(farm as never, { parcels: ['до реката'] }).parcels.map((p) => p.id)).toEqual(['p6']);
        // Control: a parcel with no nickname is labelled as before.
        expect(resolveAgainst(farm as never, { parcels: ['Парцел 3'] }).parcels[0]?.label).toBe('Юг · Парцел 3');
    });

    it('a parcel that is nowhere is asked about, with the ones like it, and its block is not taken for it (#3901)', () => {
        const north = ['Север · Парцел 1', 'Север · Парцел 2'];
        const inBlock = resolveAgainst(FARM as never, { block: 'Север', parcels: ['30'] });
        expect(inBlock.parcels).toEqual([]);
        expect(inBlock.unresolved).toEqual([{ said: '30', candidates: expect.arrayContaining(north) }]);
        const alone = resolveAgainst(FARM as never, { parcels: ['Север 30'] });
        expect(alone.unresolved).toEqual([{ said: 'Север 30', candidates: expect.arrayContaining(north) }]);
        // One that is in another block stands beside the whole of the first, as before.
        const both = resolveAgainst(FARM as never, { block: 'Север', parcels: ['Парцел 3'] });
        expect(both.unresolved).toEqual([]);
        expect(both.parcels.length).toBeGreaterThan(2);
    });

    it('fold drops the noun, the case and the quotes', () => {
        expect(fold('  Нивата  «До Реката» ')).toBe('до реката');
    });
});

describe('propose_treatment asks until the record is complete', () => {
    const ctx = makeRequestContext('EDITOR');
    beforeEach(() => {
        unusualDose.mockReset();
        unusualDose.mockResolvedValue(null);
        checkSprayInRegister.mockReset();
        checkSprayInRegister.mockResolvedValue({ registerOf: null, findings: [], unclear: [] });
        listParcelPlaceOptions.mockReset();
        listParcelPlaceOptions.mockResolvedValue(FARM);
        assertModuleEnabled.mockReset();
        assertModuleEnabled.mockResolvedValue(undefined);
    });

    it('an incomplete record proposes NOTHING and names what to ask', async () => {
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify({
            kind: 'SPRAY', productName: 'Децис', blockName: 'Север',
        }), FULL_TOOL_ACCESS);
        expect(out.ok).toBe(true);
        expect(out.proposal).toBeNull();
        const body = JSON.parse(out.content);
        expect(body.prepared).toBe(false);
        expect(body.missing).toEqual(expect.arrayContaining(['dose', 'date']));
        expect(body.understood.fields).toEqual(['Север · Парцел 1', 'Север · Парцел 2']);
    });

    it('an ambiguous field is asked about even when everything else is there', async () => {
        listParcelPlaceOptions.mockResolvedValue([...FARM, P('p5', 'Парцел 5', 'Североизток')]);
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify({
            kind: 'SPRAY', productName: 'Децис', doseValue: 0.05, doseUnit: 'л/дка',
            occurredOn: '2026-11-16', targetNote: 'листни въшки', blockName: 'северо',
        }), FULL_TOOL_ACCESS);
        expect(out.proposal).toBeNull();
        expect(JSON.parse(out.content).unresolved[0].candidates).toHaveLength(2);
    });

    it('a complete record is proposed WHOLE, with the parcels the server resolved', async () => {
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify({
            kind: 'SPRAY', productName: 'Децис', doseValue: 0.05, doseUnit: 'л/дка',
            occurredOn: '2026-11-16', targetNote: 'листни въшки', crop: 'пшеница', phenophaseUnknown: true,
        }), FULL_TOOL_ACCESS);
        expect(out.ok).toBe(true);
        expect(out.proposal).toEqual({
            kind: 'treatment',
            draft: {
                kind: 'SPRAY', productName: 'Децис', doseValue: 0.05, occurredOn: '2026-11-16',
                targetNote: 'листни въшки', doseUnitLabel: 'л/дка',
                chosenParcels: [
                    { id: 'p1', label: 'Север · Парцел 1', crop: 'Wheat' },
                    { id: 'p2', label: 'Север · Парцел 2', crop: 'Wheat' },
                ],
            },
        });
        expect(assertModuleEnabled).toHaveBeenCalledWith(ctx, 'JOURNAL');
    });

    // Owner, 2026-12-31 (#4123).
    describe('the crop, and then its growth stage', () => {
        const said = { kind: 'SPRAY', productName: 'Децис', doseValue: 0.05, doseUnit: 'л/дка', occurredOn: '2026-11-16', targetNote: 'въшки' };
        const BUTTONS = { ...FULL_TOOL_ACCESS, replies: true };
        const call = async (args: object, access: object = BUTTONS) => {
            const out = await runTool(ctx, 'propose_treatment', JSON.stringify(args), access as never);
            return { out, body: JSON.parse(out.content) };
        };

        it('with no field said, it asks for the crop and offers the farm\'s own', async () => {
            const { out, body } = await call(said);
            expect(body.missing).toEqual([expect.stringMatching(/^crop, and where it is/)]);
            expect(out.replies).toEqual(['Рапица', 'Пшеница', 'Лимец']);
            expect(body.offer.how).toContain('buttons');
        });

        it('with everything else said, it asks for the stage and offers those of the crop', async () => {
            const { out, body } = await call({ ...said, blockName: 'Север' });
            expect(out.proposal).toBeNull();
            expect(body).toMatchObject({ prepared: false, growthStageToAsk: { crop: 'Пшеница' } });
            expect(out.replies).toContain('Братене (BBCH 21–29)');
            expect(out.replies?.at(-1)).toBe('Без фенофаза');
            // Not before: one question at a time.
            const early = await call({ ...said, doseValue: undefined, blockName: 'Север' });
            expect(early.body).not.toHaveProperty('growthStageToAsk');
            expect(early.out.replies).toEqual([]);
        });

        it('an app without the buttons has them in the question', async () => {
            expect((await call({ ...said, blockName: 'Север' }, FULL_TOOL_ACCESS)).body.offer.how).toContain('List these');
        });

        it('the stage goes in the form as it is written there, or not at all', async () => {
            const chosen = await call({ ...said, blockName: 'Север', phenophase: 'братене' });
            expect(chosen.out.proposal?.draft).toMatchObject({ phenophase: 'Братене (BBCH 21–29)' });
            expect(chosen.out.replies).toEqual([]);
            const unknown = await call({ ...said, blockName: 'Север', phenophaseUnknown: true });
            expect(unknown.out.proposal?.draft).not.toHaveProperty('phenophase');
            expect(unknown.out.proposal?.draft).not.toHaveProperty('phenophaseUnknown');
        });

        it('a sowing has no stage', async () => {
            const { body } = await call({ ...said, kind: 'SEED', targetNote: undefined, blockName: 'Север' });
            expect(body).not.toHaveProperty('growthStageToAsk');
        });

        it('a crop beside a field is that part of it, not the crop everywhere', async () => {
            listParcelPlaceOptions.mockResolvedValue([...FARM, P('p6', 'Парцел 6', 'Юг', { cropType: 'Wheat' })]);
            const mixed = await call({ ...said, blockName: 'Юг' });
            expect(mixed.out.replies).toEqual(['Рапица', 'Пшеница']);
            const narrowed = await call({ ...said, blockName: 'Юг', crop: 'пшеница', phenophase: 'братене' });
            expect((narrowed.out.proposal?.draft as { chosenParcels: { id: string }[] }).chosenParcels.map((p) => p.id)).toEqual(['p6']);
            const none = await call({ ...said, blockName: 'Север', crop: 'рапица' });
            expect(none.body.unresolved).toEqual([{ said: 'рапица', candidates: ['Wheat'] }]);
        });
    });

    it('a spray whose pest was not said is still prepared, and the answer is told so', async () => {
        const said = {
            kind: 'SPRAY', productName: 'Децис', doseValue: 0.05, doseUnit: 'л/дка',
            occurredOn: '2026-11-16', crop: 'пшеница', phenophaseUnknown: true,
        };
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify(said), FULL_TOOL_ACCESS);
        expect(out.proposal?.draft).not.toHaveProperty('targetNote');
        expect(JSON.parse(out.content)).toMatchObject({
            prepared: true, leftEmpty: ['target (the pest, disease or weed)'],
        });

        const named = await runTool(
            ctx, 'propose_treatment', JSON.stringify({ ...said, targetNote: 'въшки' }), FULL_TOOL_ACCESS,
        );
        expect(JSON.parse(named.content)).not.toHaveProperty('leftEmpty');
    });

    it('a dose far from the farm\'s usual one is asked about, and prepared once the person says it is right (#3901)', async () => {
        const said = {
            kind: 'SPRAY', productName: 'Децис', doseValue: 200, doseUnit: 'мл/дка', occurredOn: '2026-11-16', crop: 'пшеница', phenophaseUnknown: true,
        };
        unusualDose.mockResolvedValue({ usual: '20 мл/дка', on: '2026-05-03' });
        const asked = await runTool(ctx, 'propose_treatment', JSON.stringify(said), FULL_TOOL_ACCESS);
        expect(asked.proposal).toBeNull();
        expect(JSON.parse(asked.content)).toMatchObject({
            prepared: false, doseToConfirm: { said: '200 мл/дка', usual: '20 мл/дка', on: '2026-05-03' },
        });
        expect(unusualDose).toHaveBeenCalledWith(ctx, { product: 'Децис', value: 200, unit: 'мл/дка' });

        unusualDose.mockClear();
        const right = await runTool(ctx, 'propose_treatment', JSON.stringify({ ...said, doseConfirmed: true }), FULL_TOOL_ACCESS);
        expect(right.proposal?.draft).toMatchObject({ doseValue: 200 });
        expect(right.proposal?.draft).not.toHaveProperty('doseConfirmed');
        expect(unusualDose).not.toHaveBeenCalled();
    });

    it('what does not agree with the register is said beside the prepared form, and stops nothing (#4037)', async () => {
        const said = { kind: 'SPRAY', productName: 'Децис', doseValue: 90, doseUnit: 'мл/дка', occurredOn: '2026-11-16', crop: 'пшеница', phenophaseUnknown: true };
        const agreed = await runTool(ctx, 'propose_treatment', JSON.stringify(said), FULL_TOOL_ACCESS);
        expect(JSON.parse(agreed.content)).not.toHaveProperty('registerWarnings');
        expect(checkSprayInRegister).toHaveBeenCalledWith(ctx, { product: 'Децис', crop: 'Wheat', dose: 90, unit: 'мл/дка' });

        const findings = [{ code: 'DOSE_ABOVE', limit: 50, unit: 'мл/дка' }];
        checkSprayInRegister.mockResolvedValue({ registerOf: '2026-12-27', findings, unclear: [] });
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify(said), FULL_TOOL_ACCESS);
        expect(out.proposal?.draft).toMatchObject({ doseValue: 90 });
        expect(JSON.parse(out.content)).toMatchObject({ prepared: true, registerWarnings: findings, registerOf: '2026-12-27' });
    });

    it('a field spanning two crops is asked about — one record is one crop', async () => {
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify({
            kind: 'SPRAY', productName: 'Децис', doseValue: 0.05, doseUnit: 'л/дка',
            occurredOn: '2026-11-16', targetNote: 'листни въшки', parcelNumbers: ['Парцел 1', 'Парцел 3'],
        }), FULL_TOOL_ACCESS);
        expect(out.proposal).toBeNull();
        const asked = JSON.parse(out.content).unresolved;
        expect(asked[0].candidates).toEqual(['Wheat', 'Canola']);
    });

    it('a parcel with no crop recorded is asked about, never proposed', async () => {
        listParcelPlaceOptions.mockResolvedValue([P('p9', 'Парцел 9', 'Изток')]);
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify({
            kind: 'SPRAY', productName: 'Децис', doseValue: 0.05, doseUnit: 'л/дка',
            occurredOn: '2026-11-16', targetNote: 'листни въшки', blockName: 'Изток',
        }), FULL_TOOL_ACCESS);
        expect(out.proposal).toBeNull();
        expect(JSON.parse(out.content).unresolved[0].candidates).toEqual(['Изток · Парцел 9']);
    });

    it('an id from the model is still refused', async () => {
        const out = await runTool(ctx, 'propose_treatment', JSON.stringify({ kind: 'SPRAY', parcelIds: ['p1'] }), FULL_TOOL_ACCESS);
        expect(out.ok).toBe(false);
        expect(listParcelPlaceOptions).not.toHaveBeenCalled();
    });
});

// #3467 — a farmer names the crop with its article: «торих царевицата».
describe('a crop named with its article', () => {
    it.each([
        ['царевицата', 'maize'],
        ['пшеницата', 'wheat'],
        ['ечемикът', 'barley'],
        ['слънчогледа', 'sunflower'],
        ['царевица', 'maize'],
    ])('%s is %s', async (said, canonical) => {
        const { cropOf } = await import('@/app-layer/ai/assistant/place');
        expect(cropOf(said)).toBe(canonical);
    });

    it('control: a word that is no crop stays no crop, article or not', async () => {
        const { cropOf } = await import('@/app-layer/ai/assistant/place');
        expect(cropOf('нивата')).toBeNull();
        expect(cropOf('та')).toBeNull();
    });
});
