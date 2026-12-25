/**
 * Every action the list calls a form can be opened filled in (#3891).
 *
 * `way: 'FORM'` says the assistant fills the app's own form and the person
 * saves it. Nothing used to compare that with what the assistant can really
 * prepare, so the list could promise a form for years that nobody had built.
 *
 * So each such action is served by exactly one of two things: a web form of
 * `page_form`, which names its actions itself, or an older kind of proposal,
 * written down below. And the form saves where the action says it is saved.
 * There is no list of what is still missing: it is empty, and stays so.
 *
 * ## If you came here because it failed
 *
 * You added an action with `way: 'FORM'`. Either build its form
 * (`src/lib/assistant/page-forms.ts`), or say `way: 'SCREEN'`: the assistant
 * then opens the page and the person does it there.
 */
import { ASSISTANT_ACTIONS } from '../../src/lib/assistant/actions';
import { PAGE_FORM, PAGE_FORMS } from '../../src/lib/assistant/page-forms';
import { PROPOSAL_KIND_ROUTE } from '../helpers/proposal-kind-routes';

/** Action → the kind of proposal that fills its form, by its name in `PROPOSAL_KIND_ROUTE`. */
const SERVED_BY: Readonly<Record<string, string>> = {
    'diary.treatment-add': 'treatment',
    'diary.treatment-correct': 'change.diary_record',
    'diary.activity-add': 'activity',
    'diary.activity-correct': 'change.diary_record',
    'diary.entry-add': 'activity',
    'grain.cost-add-many': 'cost',
    'grain.cost-edit': 'change.expense',
    'map.crop-season-add': 'crop_season',
    'map.weeds-add': 'weeds',
    'market.listing-add': 'listing',
    'market.listing-edit': 'change.listing',
    'market.inquiry-send': 'message.listing',
    'market.insurance-ask': 'insurance',
    'market.offer-ask': 'offer_request',
    'stock.delivery': 'stock_receipt',
    'stock.lot-add': 'stock_receipt',
    'stock.count': 'change.stock_count',
    'stock.adjust': 'change.stock_count',
    'stock.product-edit': 'change.product',
    'tasks.finish': 'task_close',
    'tasks.weeds-seen': 'weeds',
};

/** Served by a form that saves through another route, and why that is the same thing to the person. */
const SAVED_ELSEWHERE: Readonly<Record<string, string>> = {
    'diary.activity-correct': 'one kind corrects both; the form picks the route of the record it has open',
    'diary.entry-add': 'new work is written as an activity, the form that also says where and with what',
    'grain.cost-add-many': 'several costs are several forms of one answer (#3890)',
    'stock.lot-add': 'a batch comes into the store as a delivery',
    'stock.count': 'a count that was said is about one product, which the correction of its stock takes',
    'tasks.weeds-seen': 'weeds seen are written on the field, with a task or without',
};

const FORMS = ASSISTANT_ACTIONS.filter((a) => a.way === 'FORM');

/** Action → every form that serves it. */
function servers(): Map<string, string[]> {
    const by = new Map<string, string[]>();
    const put = (action: string, form: string) => void by.set(action, [...(by.get(action) ?? []), form]);
    for (const form of PAGE_FORMS) {
        for (const action of new Set([PAGE_FORM[form].add, PAGE_FORM[form].edit ?? PAGE_FORM[form].add])) {
            put(action, `page_form.${form}`);
        }
    }
    for (const [action, kind] of Object.entries(SERVED_BY)) put(action, kind);
    return by;
}

/** `/api/t/[tenantSlug]/leases/[leaseId]` and `leases/[id]` are one route. */
const bare = (route: string) =>
    route.replace(/^\S+ /, '').replace(/^\/api\/t\/\[tenantSlug\]\//, '').replace(/^\/api/, '').replace(/\[\w+\]/g, '[]');

/** A saved record is corrected under the route it was made at. */
const savesAt = (covers: readonly string[], route: string) =>
    covers.some((c) => bare(c) === bare(route) || bare(c).startsWith(`${bare(route)}/[]`));

describe('every form of the action list', () => {
    const by = servers();

    it('reads the list', () => {
        expect(FORMS.length).toBeGreaterThan(40);
        expect(FORMS.length).toBeLessThan(ASSISTANT_ACTIONS.length);
    });

    it('is filled by exactly one form', () => {
        const wrong = FORMS.flatMap((a) => {
            const found = by.get(a.key) ?? [];
            return found.length === 1 ? [] : [`${a.key} «${a.title}»: ${found.join(', ') || 'no form'}`];
        });
        expect(wrong).toEqual([]);
    });

    it('nothing here serves an action that is not a form', () => {
        const forms = new Set(FORMS.map((a) => a.key));
        expect([...by.keys()].filter((key) => !forms.has(key))).toEqual([]);
        expect(Object.values(SERVED_BY).filter((kind) => !(kind in PROPOSAL_KIND_ROUTE))).toEqual([]);
    });

    it('is saved where the action says, or the difference is explained', () => {
        const elsewhere = FORMS.filter((a) => {
            const route = PROPOSAL_KIND_ROUTE[by.get(a.key)?.[0] ?? ''];
            return route !== undefined && !savesAt(a.covers, route);
        }).map((a) => a.key);
        expect(elsewhere.sort()).toEqual(Object.keys(SAVED_ELSEWHERE).sort());
    });

    it('control: two routes that only begin alike are not one', () => {
        expect(savesAt(['PATCH /api/t/[tenantSlug]/leases/[leaseId]'], 'leases')).toBe(true);
        expect(savesAt(['POST /api/t/[tenantSlug]/leases-old'], 'leases')).toBe(false);
        expect(savesAt(['POST /api/t/[tenantSlug]/journal'], 'journal/activities')).toBe(false);
    });
});
