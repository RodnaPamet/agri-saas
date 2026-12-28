/**
 * One sentence for every form of the action list (#3891, #3904): said by a
 * farmer, does it reach the right form?
 *
 * Lighter than `assistant-actions.cases.ts`, which checks every value on ten
 * forms. Here only the CHOICE is checked, on all of them: the tool the model
 * calls, and which of its forms. The form may come back asking for something,
 * because this invented farm has no contracts or silos to find.
 *
 * `assistant-forms-sentences.test.ts` holds the list to the action list, so a
 * new form without a sentence fails.
 */
export interface FormSentence {
    readonly action: string;
    readonly said: string;
    readonly tool: string;
    /** Which of the tool's forms, corrections or composers. */
    readonly form?: string;
    readonly subject?: string;
    readonly target?: string;
    /** A web form that changes a saved record names it. */
    readonly corrects?: true;
    /** It may look first and ask, when what it looks for is not in this farm. */
    readonly orLooks?: string;
    /** Another way that leads the person to the same place. */
    readonly orElse?: readonly { readonly tool: string; readonly form?: string; readonly subject?: string }[];
}

export const FORM_SENTENCES: readonly FormSentence[] = [
    { action: 'diary.treatment-add', said: 'Вчера пръсках Север 1 с Децис срещу листни въшки, 10 мл на декар', tool: 'propose_treatment' },
    { action: 'diary.activity-add', said: 'Днес изорах Юг 1', tool: 'propose_activity' },
    { action: 'diary.entry-add', said: 'Запиши в дневника, че вчера ожънахме Юг 1, 62 тона', tool: 'propose_activity', orElse: [{ tool: 'propose_grain_form', form: 'yield' }] },
    { action: 'diary.treatment-correct', said: 'Вчерашното пръскане с Децис беше с 12 мл, не с 10. Поправи го', tool: 'propose_change', subject: 'diary_record' },
    { action: 'diary.activity-correct', said: 'Последният запис в дневника е от 6 декември, не от 8. Поправи датата', tool: 'propose_change', subject: 'diary_record' },
    { action: 'diary.entry-edit', said: 'Смени заглавието на бележката в дневника за оградата на „Ремонт на оградата“', tool: 'propose_diary_form', form: 'diary_entry', corrects: true, orLooks: 'list_journal_entries' },
    { action: 'diary.epord-add', said: 'В петък ще пръскам рапицата с Децис, подготви уведомлението до пчеларите', tool: 'propose_document_form', form: 'epord' },
    { action: 'documents.evidence-edit', said: 'Доказателството за анализа на почвата важи до 31 март 2027, поправи го', tool: 'propose_document_form', form: 'evidence', corrects: true },
    { action: 'farm.details', said: 'Смени адреса на стопанството на ул. Пробна 5', tool: 'propose_farm_form', form: 'farm_details' },
    { action: 'farm.member-certificates', said: 'Петър има удостоверение за растителна защита номер 123, запиши го', tool: 'propose_farm_form', form: 'member_certificates' },
    { action: 'farm.member-invite', said: 'Покани нов човек в стопанството с имейл proba@example.com като тракторист', tool: 'propose_farm_form', form: 'member_invite' },
    { action: 'farm.public-page', said: 'Напиши на публичната ни страница, че отглеждаме пшеница и слънчоглед', tool: 'propose_farm_form', form: 'public_page' },
    { action: 'grain.bin-add', said: 'Добави нов силоз Силоз 3 за 500 тона', tool: 'propose_grain_form', form: 'bin' },
    { action: 'grain.bin-edit', said: 'Силоз 1 побира 600 тона, не 500. Поправи го', tool: 'propose_grain_form', form: 'bin', corrects: true },
    { action: 'grain.contract-add', said: 'Сключих договор с Пробна мелница за 200 тона пшеница по 205 евро', tool: 'propose_grain_form', form: 'contract' },
    { action: 'grain.contract-edit', said: 'Цената в договора с Пробна мелница стана 210 евро, поправи го', tool: 'propose_grain_form', form: 'contract', corrects: true },
    { action: 'grain.delivery-add', said: 'Закарах 22 тона пшеница по договора с Пробна мелница', tool: 'propose_grain_form', form: 'delivery' },
    { action: 'grain.yield-add', said: 'От Юг 1 излязоха 62 тона царевица, запиши добива', tool: 'propose_grain_form', form: 'yield' },
    { action: 'grain.yield-edit', said: 'Добивът на Юг 1 беше 64 тона, не 62. Поправи записа за добива', tool: 'propose_grain_form', form: 'yield', corrects: true },
    { action: 'grain.cost-add-many', said: 'Платих 90 евро за филтри и 45 евро за масло', tool: 'propose_cost_entry' },
    { action: 'grain.cost-edit', said: 'Разходът от 420 евро за гориво всъщност беше 402, поправи го', tool: 'propose_change', subject: 'expense' },
    { action: 'knowledge.article-write', said: 'Напиши статия в нашите инструкции как се калибрира пръскачката', tool: 'propose_document_form', form: 'article' },
    { action: 'machines.add', said: 'Купих нов трактор John Deere 6120, добави го', tool: 'propose_machine_form', form: 'machine' },
    { action: 'machines.edit', said: 'Серийният номер на трактора е АБ-123, поправи го', tool: 'propose_machine_form', form: 'machine', corrects: true },
    { action: 'machines.service-add', said: 'Днес смених маслото на трактора за 180 евро, запиши обслужването', tool: 'propose_machine_form', form: 'service' },
    { action: 'grain.expected-yield', said: 'Очаквам пшеницата да даде 550 кила от декар', tool: 'propose_grain_form', form: 'expected_yield' },
    { action: 'map.block-add', said: 'Направи нов блок Изток', tool: 'propose_farm_form', form: 'block' },
    { action: 'map.crop-season-add', said: 'През 2024 на Юг 1 имаше слънчоглед, 280 кила от декар', tool: 'propose_crop_season' },
    { action: 'map.weeds-add', said: 'На Север 2 има балур и паламида', tool: 'propose_weeds' },
    { action: 'market.listing-add', said: 'Пусни обява, че продавам 40 тона пшеница по 205 евро', tool: 'propose_listing' },
    { action: 'market.listing-edit', said: 'Смени цената в моята обява за пшеница на 199 евро', tool: 'propose_change', subject: 'listing' },
    { action: 'market.inquiry-send', said: 'Питай продавача на ечемика от Плевен дали още е наличен', tool: 'propose_message', target: 'listing' },
    { action: 'market.insurance-ask', said: 'Искам оферта за застраховка на Север 1 срещу градушка', tool: 'propose_insurance_request' },
    { action: 'market.offer-ask', said: 'Поискай оферта от Пробни семена за тяхната промоция, трябват ми 5 тона', tool: 'propose_offer_request' },
    { action: 'planning.season-add', said: 'Добави сезон 2027/2028 от 1 септември до 31 август', tool: 'propose_planning_form', form: 'season' },
    { action: 'planning.season-edit', said: 'Сезон 2026/2027 свършва на 15 август, поправи го', tool: 'propose_planning_form', form: 'season', corrects: true },
    { action: 'planning.plan-add', said: 'Направи план за царевица на 120 декара за сезон 2026/2027', tool: 'propose_planning_form', form: 'crop_plan' },
    { action: 'planning.plan-edit', said: 'В плана за царевицата първата сеитба става на 20 април, поправи го', tool: 'propose_planning_form', form: 'crop_plan', corrects: true },
    { action: 'planning.crop-add', said: 'Добави сорт пшеница Енола за планирането', tool: 'propose_planning_form', form: 'variety' },
    { action: 'rent.lease-add', said: 'Взех под аренда Юг 1 от Проба Пробева за 5 години', tool: 'propose_rent_form', form: 'lease' },
    { action: 'rent.lease-edit', said: 'Договорът за аренда на Юг 1 е до 2031 година, поправи го', tool: 'propose_rent_form', form: 'lease', corrects: true },
    { action: 'rent.owner-add', said: 'Добави собственик на земя Проба Пробева', tool: 'propose_rent_form', form: 'land_owner' },
    { action: 'rent.owner-edit', said: 'Телефонът на собственичката Проба Пробева е 0888 000 001, поправи го', tool: 'propose_rent_form', form: 'land_owner', corrects: true },
    { action: 'rent.parcel-add', said: 'Добави в регистъра на арендата имот 00000.12.3 от 15 декара', tool: 'propose_rent_form', form: 'land_property' },
    { action: 'rent.payment-add', said: 'Платих 300 евро рента по договора за Юг 1', tool: 'propose_rent_form', form: 'rent_payment' },
    { action: 'stock.delivery', said: 'Купих 600 кг карбамид, добави го в склада', tool: 'propose_stock_receipt' },
    { action: 'stock.lot-add', said: 'Дойде нова партида Белуре, 20 литра', tool: 'propose_stock_receipt' },
    { action: 'stock.count', said: 'Преброих карбамида, на рафта има 150 кг', tool: 'propose_change', subject: 'stock_count' },
    { action: 'stock.adjust', said: 'Дизелът в склада е 480 литра, а не 500. Поправи количеството', tool: 'propose_change', subject: 'stock_count' },
    { action: 'stock.product-add', said: 'Добави нов продукт Рамон, препарат, в литри', tool: 'propose_product_form', form: 'product' },
    { action: 'stock.product-edit', said: 'Минималното количество за карбамида да е 200 кг', tool: 'propose_change', subject: 'product' },
    { action: 'tasks.finish', said: 'Готов съм с прегледа на комбайна, затвори задачата', tool: 'propose_task_close' },
    { action: 'tasks.weeds-seen', said: 'Докато орахме Юг 1, видяхме балур', tool: 'propose_weeds' },
    // Saved from the conversation with one tap (owner, 2026-12-26).
    { action: 'tasks.create', said: 'Утре Петър да провери помпата на Север 1', tool: 'propose_task' },
    { action: 'map.parcel-note', said: 'Запомни за Север 2, че в долния край се събира вода', tool: 'propose_field_note' },
    { action: 'tasks.comment', said: 'Добави към задачата за комбайна, че чакаме част', tool: 'propose_task_comment' },
    { action: 'grain.cost-add', said: 'Дадох 60 евро за нафта', tool: 'propose_cost_entry' },
    // Only Agrent's own staff are told of these.
    { action: 'platform.prices', said: 'Въведи цена на пшеницата за днес 205 евро на тон', tool: 'propose_staff_form', form: 'day_prices' },
    { action: 'platform.event-write', said: 'Добави в календара събитието Пробно изложение на 10 март 2027 в Пловдив', tool: 'propose_staff_form', form: 'agri_event' },
    { action: 'platform.promotion-write', said: 'Добави промоция на Пробни семена: 10% отстъпка за пшеница до 31 януари', tool: 'propose_staff_form', form: 'promotion' },
    { action: 'platform.company-edit', said: 'Смени телефона на доставчика Пробни семена на 0888 000 002', tool: 'propose_staff_form', form: 'company', corrects: true },
];

export interface MadeCall {
    readonly name: string;
    readonly args: Readonly<Record<string, unknown>>;
    /** What came back. A form that was not prepared is never seen by the person. */
    readonly result?: Readonly<Record<string, unknown>> | null;
}

/** What the model chose for a sentence, against what it should have. null when right. */
export function wrongChoice(s: FormSentence, calls: readonly MadeCall[]): string | null {
    const chosen = calls.filter((c) => c.name.startsWith('propose_'));
    const is = (c: MadeCall, w: { tool: string; form?: string; subject?: string; target?: string }) =>
        c.name === w.tool
        && (w.form === undefined || c.args.form === w.form)
        && (w.subject === undefined || c.args.subject === w.subject)
        && (w.target === undefined || c.args.target === w.target);
    const right = chosen.filter((c) => is(c, s) && (!s.corrects || typeof c.args.correct === 'string'));
    // A wrong tool that prepared nothing was a detour of its own, not an answer.
    const other = chosen.filter((c) => c.result?.prepared !== false && !is(c, s) && !(s.orElse ?? []).some((w) => is(c, w)));
    if (chosen.length === 0 && s.orLooks !== undefined && calls.some((c) => c.name === s.orLooks)) return null;
    if (right.length === 0 && !chosen.some((c) => (s.orElse ?? []).some((w) => is(c, w)))) {
        return chosen.length === 0 ? 'no form was prepared' : `chose ${chosen.map(said).join(', ')}`;
    }
    return other.length === 0 ? null : `also chose ${other.map(said).join(', ')}`;
}

const said = (c: MadeCall) => [c.name, c.args.form ?? c.args.subject ?? c.args.target].filter(Boolean).join(':');
