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
import { ASSISTANT_TOOLS, toolDefs } from '@/app-layer/ai/assistant/tools';
import { readCatalogue } from '../../helpers/catalogue';

/** Offered with the second switch OFF, each with why it reads no farm data. */
const BASIC: Record<string, string> = {
    agrent_services: "the product's guide; without the switch it reads no module gate, so it is the same for every farm",
    soil_guide: 'the «Почва» guide, the same text for every farm',
    list_promotions: 'the platform catalogue, narrowed only by a product word from the question',
    lunar_calendar: 'computed from the date alone',
    price_trends: 'market prices, the same for every farm',
    propose_activity: 'a draft built from the question alone; it reads nothing',
    propose_cost_entry: 'a draft built from the question alone; it reads nothing',
};

/** Each farm tool → the words in `aiConsent.dialog.extraBody` that cover it, [bg, en]. */
const COVERED_BY: Record<string, readonly [string, string]> = {
    list_farm_tasks: ['задачи', 'tasks'],
    search_past_conversations: ['предишните Ви разговори', 'earlier conversations'],
    list_journal_entries: ['дневник', 'diary'],
    offer_diary_document: ['дневник', 'diary'],
    list_cost_entries: ['разходи', 'costs'],
    list_exchange_listings: ['обявите в „Борса“', 'listings in “Exchange”'],
    list_blocks: ['блокове и складове', 'blocks and stores'],
    propose_treatment: ['блокове', 'blocks'],
    analyze_block_risk: ['рисковете за полетата', 'field risks'],
    parcel_risk_trend: ['рисковете за полетата', 'field risks'],
    grain_calculator: ['„Калкулатор“', '“Calculator”'],
};

const names = Object.keys(ASSISTANT_TOOLS).sort();
const farmTools = names.filter((n) => ASSISTANT_TOOLS[n]!.farmData);

describe('without the second switch', () => {
    it('toolDefs offers exactly the reviewed basic tools', () => {
        expect(names.length).toBeGreaterThanOrEqual(18);
        const offered = toolDefs({ farmData: false }).map((d) => d.name).sort();
        expect(offered).toEqual(Object.keys(BASIC).sort());
        for (const reason of Object.values(BASIC)) expect(reason.length).toBeGreaterThan(20);
    });

    it('with it, toolDefs offers every registered tool', () => {
        expect(toolDefs({ farmData: true }).map((d) => d.name).sort()).toEqual(names);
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
