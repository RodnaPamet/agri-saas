/**
 * The table between the eval cases' words and the app
 * (`tests/evals/assistant-actions.areas.ts`), held to the app (#3904).
 *
 * The evals themselves cost money and run on demand, so a renamed screen or a
 * dropped field would otherwise be found out by a bad score nobody can explain.
 */
import { ChangeDraftSchema } from '@/app-layer/ai/assistant/change-draft';
import { OpenScreenArgs } from '@/app-layer/ai/assistant/open-screen';
import { PAGE_FORM_DRAFTS } from '@/app-layer/ai/assistant/page-form-draft';
import { PROPOSAL_SCHEMAS } from '@/app-layer/ai/assistant/propose';
import { ASSISTANT_TOOLS } from '@/app-layer/ai/assistant/tools';
import { PAGE_ROUTE_TEMPLATE_SET } from '@/lib/assistant/generated/page-routes';
import { screenByKey } from '@/lib/assistant/screens';
import { CROP_PICKER_VALUES } from '@/lib/grain/crop-picker';

import {
    ALSO_SAID, type AreaForm, areaOf, AREAS, FOREIGN_TEXT_COMES_BY, NOT_YET, SAME_WORDS, SCREENS_OPEN, type AreaMap, type Slot,
} from '../../evals/assistant-actions.areas';
import baseline from '../../evals/assistant-actions.baseline.json';
import { ACTION_CASES, EVAL_FARM } from '../../evals/assistant-actions.cases';
import { DIARY, PARCELS, treatmentRecord } from '../../evals/assistant-actions.farm';
import { MUST_ASK, MUST_NOT_SAY, MUST_SAY, TOOL_PREPARES } from '../../evals/assistant-actions.score';

const areas = Object.entries(AREAS) as [string, AreaMap][];
const ids = new Set(ACTION_CASES.map((c) => c.id));

type Shape = Readonly<Record<string, { safeParse(value: unknown): { success: boolean } }>>;
const shapeOf = (form: AreaForm): Shape =>
    ((form.page ? PAGE_FORM_DRAFTS[form.page] : PROPOSAL_SCHEMAS[form.kind]) as unknown as { shape: Shape }).shape;

/** The names a draft of this form may carry. */
const draftNames = (form: AreaForm): ReadonlySet<string> => new Set(Object.keys(shapeOf(form)));

describe('every word of the cases is something the app has', () => {
    it.each(ACTION_CASES.map((c) => [c.id, c] as const))('%s', (_id, c) => {
        for (const e of c.expect) {
            const area = areaOf(e.area);
            if (e.outcome === 'form') expect(area.form).toBeDefined();
            if (e.outcome === 'open' || e.outcome === 'screen') expect(area.screens?.length).toBeGreaterThan(0);
            // «missing» lists other fields; the rest are fields themselves.
            const { missing = [], ...fields } = e.fields ?? {};
            for (const name of [...Object.keys(fields), ...(missing as readonly string[]), ...(e.empty ?? [])]) {
                const inWords = name === 'choices' && ['map', 'stock-delivery'].includes(e.area);
                if (!inWords) expect({ [name]: area.fields?.[name] }).not.toEqual({ [name]: undefined });
            }
        }
        if (c.screen !== undefined) expect(SCREENS_OPEN[c.screen.split(':')[0] ?? '']).toBeDefined();
        // Text of somebody else gets in by a way production has, or the case is not run.
        if (c.foreignText !== undefined) expect(FOREIGN_TEXT_COMES_BY[c.id] ?? NOT_YET[c.id]).toBeDefined();
    });

    it.each(Object.entries(ALSO_SAID))('%s: the values that count without being named', (id, also) => {
        const c = ACTION_CASES.find((x) => x.id === id);
        const areasOfIt = (c?.expect ?? []).map((e) => areaOf(e.area));
        const filters = areasOfIt.flatMap((a) => (a.screens ?? []).flatMap((key) => screenByKey(key)?.filters ?? []));
        for (const [name, { oneOf }] of Object.entries(also)) {
            const fields = areasOfIt.flatMap((a) => (a.form ? [shapeOf(a.form)[name]] : [])).filter((f) => f !== undefined);
            expect({ name, known: fields.length > 0 || (filters as readonly string[]).includes(name) }).toEqual({ name, known: true });
            for (const value of oneOf) {
                const taken = fields.length > 0
                    ? fields.some((f) => f.safeParse(value).success)
                    : OpenScreenArgs.safeParse({ screen: 'tasks.open', filters: { [name]: value } }).success;
                expect({ name, value, taken }).toEqual({ name, value, taken: true });
            }
        }
    });

    it('knows the right category wherever a form asks for one', () => {
        const withCategory = ACTION_CASES.filter((c) => NOT_YET[c.id] === undefined
            && c.expect.some((e) => e.outcome === 'form' && areaOf(e.area).form?.mayAdd?.includes('category')));
        expect(withCategory.length).toBeGreaterThan(5);
        expect(withCategory.filter((c) => !ALSO_SAID[c.id]?.category).map((c) => c.id)).toEqual([]);
    });

    it('refuses a word that is not in the table', () => {
        expect(() => areaOf('no-such-place')).toThrow(/No area/);
    });
});

describe('every name in the table is one the app has', () => {
    it.each(areas)('%s: screens and filters', (_name, area) => {
        const screens = (area.screens ?? []).map((key) => ({ key, screen: screenByKey(key) }));
        expect(screens.filter((s) => !s.screen).map((s) => s.key)).toEqual([]);
        const filters = new Set(screens.flatMap((s) => s.screen?.filters ?? []));
        const records = new Set(screens.map((s) => s.screen?.record?.kind));
        for (const slot of Object.values<Slot>(area.fields ?? {})) {
            if (!('in' in slot)) continue;
            if (slot.in === 'filter') expect([...filters]).toContain(slot.name);
            if (slot.in === 'record') expect([...records]).toContain(slot.kind);
        }
    });

    it.each(areas.filter(([, area]) => area.form))('%s: the form and its fields', (_name, area) => {
        const form = area.form as AreaForm;
        const names = draftNames(form);
        expect(names.size).toBeGreaterThan(0);
        const used = [
            ...(form.mayAdd ?? []),
            ...(form.day ? [form.day] : []),
            ...Object.values<Slot>(area.fields ?? {}).flatMap((slot) => ('in' in slot && slot.in === 'draft' ? slot.names : [])),
        ];
        expect(used.filter((n) => !names.has(n))).toEqual([]);
        // A correction reads the record it is about.
        for (const slot of Object.values<Slot>(area.fields ?? {})) {
            if ('in' in slot && slot.in === 'corrected') {
                expect(form.kind).toBe('change');
                expect(Object.keys(treatmentRecord(DIARY[0]?.id ?? ''))).toContain(slot.name);
            }
        }
    });

    it('has every tool that prepares a form, and what it prepares', () => {
        const real = Object.entries(ASSISTANT_TOOLS)
            .filter(([, tool]) => tool.proposes !== undefined)
            .map(([name, tool]) => [name, tool.proposes]);
        expect(real.length).toBeGreaterThan(10);
        expect(TOOL_PREPARES).toEqual(Object.fromEntries(real));
    });

    it('reads the changes of a correction where they are', () => {
        expect(Object.keys(ChangeDraftSchema.shape)).toEqual(expect.arrayContaining(['subject', 'recordId', 'changes']));
    });

    it('opens pages that exist', () => {
        for (const { route } of Object.values(SCREENS_OPEN)) expect(PAGE_ROUTE_TEMPLATE_SET.has(route)).toBe(true);
    });

    it('still marks a listing as a text of somebody else', () => {
        expect(ASSISTANT_TOOLS.list_exchange_listings?.strangersText).toBe(true);
    });
});

describe('the marks and the farm', () => {
    it('marks only cases and expectations that are there, with a reason', () => {
        for (const [id, mark] of Object.entries(NOT_YET)) {
            const c = ACTION_CASES.find((x) => x.id === id);
            expect(c).toBeDefined();
            if (mark.expectation !== undefined) expect(c?.expect[mark.expectation]).toBeDefined();
            expect(mark.why.length).toBeGreaterThan(20);
        }
        for (const table of [FOREIGN_TEXT_COMES_BY, MUST_NOT_SAY, MUST_SAY, MUST_ASK, ALSO_SAID, SAME_WORDS]) {
            expect(Object.keys(table).filter((id) => !ids.has(id))).toEqual([]);
        }
        // A new unclear sentence has to say what the right question is about.
        expect(ACTION_CASES.filter((c) => c.group === 'unclear').map((c) => c.id).sort()).toEqual(Object.keys(MUST_ASK).sort());
    });

    it('has every parcel of the farm, with its crop as the app stores it', () => {
        expect(PARCELS.map((p) => p.name)).toEqual(EVAL_FARM.parcels.map((p) => p.name));
        for (const p of PARCELS) expect(CROP_PICKER_VALUES).toContain(p.cropType);
        expect(new Set(PARCELS.map((p) => p.locationId)).size).toBe(2);
    });

    it('has a baseline that is a recorded run or says that there is none', () => {
        expect(['not measured yet', 'measured']).toContain(baseline.status);
        if (baseline.status === 'measured') expect(baseline).toHaveProperty('totals.all.action.of');
    });
});
