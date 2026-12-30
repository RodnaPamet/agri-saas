/**
 * What the assistant may be offered without «Асистентът да вижда данните на
 * стопанството», and whether the consent text names everything it may read
 * with it.
 *
 * Both populations are DERIVED from `ASSISTANT_TOOLS`, so a new tool fails
 * here until somebody decides which side it is on and, for a farm tool, which
 * words in the consent text cover it. A farm tool the text does not name
 * would send data the person was never told about.
 */
import { PAGE_FORMS } from '@/lib/assistant/page-forms';
import { CHANGE_SUBJECTS } from '@/app-layer/ai/assistant/change-draft';
import { MESSAGE_TARGETS, PROPOSAL_KINDS } from '@/app-layer/ai/assistant/propose';
import { ASSISTANT_TOOLS, toolDefs } from '@/app-layer/ai/assistant/tools';
import { ASSISTANT_SCREENS } from '@/lib/assistant/screens';
import { readCatalogue } from '../../helpers/catalogue';

/** Offered with the second switch OFF, each with why it reads no farm data. */
const BASIC: Record<string, string> = {
    agrent_services: "the product's guide; without the switch it reads no module gate, so it is the same for every farm",
    farm_sector_statistics: "the country's published counts of farmers, the same for every farm; it reads no farm",
    soil_guide: 'the «Почва» guide, the same text for every farm',
    list_promotions: 'the platform catalogue, narrowed only by a product word from the question',
    lunar_calendar: 'computed from the date alone',
    register_products: 'the national register of authorised products, the same for every farm',
    price_trends: 'market prices, the same for every farm',
    propose_activity: 'a draft built from the question alone; it reads nothing',
    propose_cost_entry: 'a draft built from the question alone; it reads nothing',
    propose_stock_receipt: 'a draft built from the question alone; without the switch it does not look the product up',
    propose_listing: 'a draft built from the question alone; it reads no listing',
    propose_offer_request: 'the platform catalogue of offers, the same for every farm',
    propose_staff_form: 'what Agrent\'s own staff publish to every farm, and only on the platform farm; it reads no farm',
    open_screen: 'the app\'s own screens; without the switch it looks up only books and channels, the same for every farm',
};

/** Each farm tool → the words in `aiConsent.dialog.extraBody` that cover it, [bg, en]. */
const COVERED_BY: Record<string, readonly [string, string]> = {
    list_farm_tasks: ['задачи', 'tasks'],
    search_past_conversations: ['предишните Ви разговори', 'earlier conversations'],
    list_journal_entries: ['дневник', 'diary'],
    offer_diary_document: ['дневник', 'diary'],
    // A saved document's name never comes back to the model: only that it was found.
    offer_file: ['записите на стопанството', 'farm\'s records'],
    list_cost_entries: ['разходи', 'costs'],
    list_exchange_listings: ['обявите в „Борса“', 'listings in “Exchange”'],
    list_blocks: ['блокове и складове', 'blocks and stores'],
    list_stock: ['с количествата и цените', 'with their quantities and prices'],
    propose_treatment: ['блокове', 'blocks'],
    propose_change: ['дневник, задачи, разходи, блокове и складове', 'diary, tasks, costs, blocks and stores'],
    propose_task: ['блокове', 'blocks'],
    propose_task_close: ['задачи', 'tasks'],
    propose_task_comment: ['задачи', 'tasks'],
    propose_field_note: ['блокове', 'blocks'],
    propose_weeds: ['блокове', 'blocks'],
    propose_crop_season: ['блокове', 'blocks'],
    propose_insurance_request: ['блокове', 'blocks'],
    // The crop and quantity of a listing; a person's name never comes back.
    propose_message: ['обявите в „Борса“', 'listings in “Exchange”'],
    // Only the words that name a record come back, never another record's contents.
    propose_machine_form: ['блокове', 'blocks'],
    propose_grain_form: ['блокове', 'blocks'],
    propose_planning_form: ['блокове', 'blocks'],
    propose_rent_form: ['блокове', 'blocks'],
    propose_farm_form: ['блокове', 'blocks'],
    propose_product_form: ['складове', 'stores'],
    propose_document_form: ['записите на стопанството', 'farm\'s records'],
    propose_diary_form: ['дневник', 'diary'],
    analyze_block_risk: ['рисковете за полетата', 'field risks'],
    parcel_risk_trend: ['рисковете за полетата', 'field risks'],
    // A record the person asks about, read when they ask.
    list_soil_analyses: ['другите записи', 'other records'],
    harvest_waiting_period: ['дневник', 'diary'],
    field_conclusions: ['дневник', 'diary'],
    grain_calculator: ['„Калкулатор“', '“Calculator”'],
};

const names = Object.keys(ASSISTANT_TOOLS).sort();
const farmTools = names.filter((n) => ASSISTANT_TOOLS[n]!.farmData);

describe('without the second switch', () => {
    it('toolDefs offers exactly the reviewed basic tools', () => {
        expect(names.length).toBeGreaterThanOrEqual(18);
        const offered = toolDefs({ farmData: false, proposals: PROPOSAL_KINDS, pageForms: PAGE_FORMS, screens: ASSISTANT_SCREENS }).map((d) => d.name).sort();
        expect(offered).toEqual(Object.keys(BASIC).sort());
        for (const reason of Object.values(BASIC)) expect(reason.length).toBeGreaterThan(20);
    });

    it('with it, toolDefs offers every registered tool', () => {
        expect(toolDefs({ farmData: true, proposals: PROPOSAL_KINDS, changes: CHANGE_SUBJECTS, messages: MESSAGE_TARGETS, pageForms: PAGE_FORMS, files: true, screens: ASSISTANT_SCREENS }).map((d) => d.name).sort()).toEqual(names);
    });
});

/*
 * With the switch off nothing about the farm is read, so a tool the model is
 * told answers "for THIS farm" would have it say «за Вашето стопанство» about
 * a list that is the same for everybody (#3821).
 */
describe('agrent_services claims to be about this farm only when it is', () => {
    const FARM_SPECIFIC = /\bthis farm\b|\byour farm\b|\bthe farm's\b|unavailableHere/i;
    const describe_ = (farmData: boolean) =>
        toolDefs({ farmData }).find((d) => d.name === 'agrent_services')!.description;

    it('off: no claim, and no field that is always empty', () => {
        expect(describe_(false)).not.toMatch(FARM_SPECIFIC);
        expect(describe_(false)).toContain('one guide for everybody');
    });

    it('on: it says so, and explains what is switched off', () => {
        expect(describe_(true)).toContain('for THIS farm');
        expect(describe_(true)).toContain('`unavailableHere`');
    });

    it('takes the same arguments either way', () => {
        const parameters = (farmData: boolean) =>
            toolDefs({ farmData }).find((d) => d.name === 'agrent_services')!.parameters;
        expect(parameters(false)).toEqual(parameters(true));
    });

    it('no farm tool carries a switch-off description, since it is never offered then', () => {
        expect(farmTools.filter((n) => ASSISTANT_TOOLS[n]!.basicDef)).toEqual([]);
    });
});

describe('the consent text names what every farm tool reads', () => {
    const extraBody = (locale: string) =>
        (readCatalogue(locale) as unknown as { aiConsent: { dialog: { extraBody: string } } }).aiConsent.dialog
            .extraBody;

    it('every farm tool has its words', () => {
        expect(farmTools.length).toBeGreaterThan(0);
        expect(farmTools).toEqual(Object.keys(COVERED_BY).sort());
    });

    it.each(farmTools)('%s is named in both languages', (tool) => {
        const [bg, en] = COVERED_BY[tool]!;
        expect(extraBody('bg')).toContain(bg);
        expect(extraBody('en')).toContain(en);
    });
});
