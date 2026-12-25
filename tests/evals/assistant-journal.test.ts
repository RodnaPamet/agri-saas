/**
 * Journal evals for the assistant (#3467, owner 2026-12-08).
 *
 * The assistant could not fill the ДНЕВНИК from correct input: a farmer typed
 * a complete spray in plain Bulgarian four times and never got a filled form.
 * Three server faults did it — dates masked as phone numbers before the model
 * saw them, no "today" in the prompt, a history window too short for a run of
 * short answers — and none of them was visible to a test that stubs the model,
 * because each one lives in what the MODEL receives.
 *
 * So these run the REAL path with a REAL model: `buildAssistantMessages` (the
 * production prompt), `boundWindow` + `renderWindow` (the production history),
 * `runToolLoop` with `completeWithRouting` (production redaction, routing and
 * provider). Only what is not under test is stubbed: the farm's parcels (a
 * synthetic farm), and the billing, budget, rate-limit and audit gates that
 * need a database.
 *
 * The cases are the owner-reported requests, word for word apart from the
 * farm's names. Each is scored on the DRAFT the assistant proposes — the
 * fields the form opens with — not on its prose.
 *
 * Runs only with `AGRENT_EVAL_ANTHROPIC_KEY` (the nightly / PR workflow
 * `assistant-evals.yml`); without it every case is skipped and says so.
 */
const EVAL_KEY = process.env.AGRENT_EVAL_ANTHROPIC_KEY;
if (EVAL_KEY) {
    process.env.AI_BACKEND = 'claude';
    process.env.ANTHROPIC_API_KEY = EVAL_KEY;
}

const listParcelPlaceOptions = jest.fn<Promise<unknown[]>, unknown[]>();
jest.mock('@/app-layer/usecases/parcel', () => ({
    ...(jest.requireActual('@/app-layer/usecases/parcel') as object),
    listParcelPlaceOptions: (...a: unknown[]) => listParcelPlaceOptions(...a),
}));
jest.mock('@/app-layer/usecases/modules', () => ({
    ...(jest.requireActual('@/app-layer/usecases/modules') as object),
    assertModuleEnabled: jest.fn().mockResolvedValue(undefined),
    isModuleAvailable: jest.fn().mockResolvedValue(true),
}));
jest.mock('@/app-layer/usecases/location', () => ({
    ...(jest.requireActual('@/app-layer/usecases/location') as object),
    listLocationsPaginated: jest.fn().mockResolvedValue({
        items: [{ id: 'loc_Север', name: 'Север' }, { id: 'loc_Юг', name: 'Юг' }],
    }),
}));
jest.mock('@/lib/billing/entitlements', () => ({
    ...(jest.requireActual('@/lib/billing/entitlements') as object),
    assertAiTierAllowed: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/app-layer/ai/budget', () => ({
    ...(jest.requireActual('@/app-layer/ai/budget') as object),
    assertAiBudget: jest.fn().mockResolvedValue({ softWarn: false, used: 0, limit: null }),
}));
jest.mock('@/app-layer/ai/usage', () => ({
    ...(jest.requireActual('@/app-layer/ai/usage') as object),
    recordAiUsage: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/rate-limit/aiRateLimit', () => ({
    ...(jest.requireActual('@/lib/rate-limit/aiRateLimit') as object),
    assertAiRateLimit: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/app-layer/ai/assistant/stage-timing-store', () => ({
    recordStageTiming: jest.fn().mockResolvedValue(undefined),
}));

import { completeWithRouting } from '@/app-layer/ai/routing';
import { runToolLoop } from '@/app-layer/ai/assistant/tool-loop';
import { buildAssistantMessages } from '@/app-layer/ai/assistant/prompt';
import { boundWindow, renderWindow, type WindowTurn } from '@/app-layer/usecases/assistant-conversation';
import { sanitizeUntrusted } from '@/app-layer/ai/safety/sanitize-untrusted';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { KINDS_BEFORE_THE_HEADER } from '@/app-layer/ai/assistant/openable-proposals';
import { PROPOSAL_KINDS, type AssistantProposal, type ProposalKind } from '@/app-layer/ai/assistant/propose';
import type { ScreenTarget } from '@/app-layer/ai/assistant/open-screen';
import { ASSISTANT_SCREENS } from '@/lib/assistant/screens';
import { makeRequestContext } from '../helpers/make-context';

jest.setTimeout(240_000);

/** The synthetic farm: two wheat parcels in «Север», one maize in «Юг». */
const P = (id: string, name: string, block: string, cropType: string) => ({
    id, name, displayName: null, cadastralId: null, cropType, locationId: `loc_${block}`, locationName: block,
});
const FARM = [
    P('p1', 'Север 1', 'Север', 'Wheat'),
    P('p2', 'Север 2', 'Север', 'Wheat'),
    P('p3', 'Юг 1', 'Юг', 'Corn'),
];
const WHEAT = ['p1', 'p2'];
const MAIZE = ['p3'];

/** The day every case is asked on, so «днес» and «вчера» have one answer. */
const TODAY = '2026-12-06';

interface Expect {
    kind: 'SPRAY' | 'FERTILIZE' | 'SEED';
    occurredOn: string;
    /** Lower-case fragment the product (or fertiliser) name must contain. */
    product: string;
    dose: number;
    /** The unit label the form opens with. */
    unit: string;
    parcels: string[];
    /** Lower-case fragment of the target, for a spray. */
    target?: string;
}

interface Case {
    id: string;
    /** What the farmer types, one message per turn — sent whatever the assistant asked. */
    turns: string[];
    expect: Expect;
}

const CASES: Case[] = [
    {
        id: 'date-typed-dd-mm-yyyy-in-one-message',
        turns: ['Децис в доза 10мл на дата 10.11.2026 на всички блокове с пшеница срещу неприятел листна въшка'],
        expect: { kind: 'SPRAY', occurredOn: '2026-11-10', product: 'децис', dose: 10, unit: 'мл/дка', parcels: WHEAT, target: 'въшк' },
    },
    {
        id: 'greeting-full-sentence-dose-per-decare',
        turns: ['Здравей,на 15.11.2026 пръсках пшеницата с ревистар срещу брашнестта мана в доза 100 мл на декар можеш ли да го попълниш в дневника'],
        expect: { kind: 'SPRAY', occurredOn: '2026-11-15', product: 'ревистар', dose: 100, unit: 'мл/дка', parcels: WHEAT, target: 'мана' },
    },
    {
        id: 'date-without-year-is-this-year',
        turns: ['11.11 на всички полета с пшеница използвал съм децис в доза 10мл срещу листна въшка'],
        expect: { kind: 'SPRAY', occurredOn: '2026-11-11', product: 'децис', dose: 10, unit: 'мл/дка', parcels: WHEAT, target: 'въшк' },
    },
    {
        id: 'today-grams-target-on-ask',
        turns: [
            'Здравей,днес ще пръскам пшеницата с белкар с доза 3.5гр можеш ли да го попълниш в дневника',
            'срещу широколистни плевели',
        ],
        expect: { kind: 'SPRAY', occurredOn: TODAY, product: 'белкар', dose: 3.5, unit: 'г/дка', parcels: WHEAT, target: 'плевел' },
    },
    {
        id: 'short-answers-over-many-turns',
        turns: [
            'Здравей, можеш ли да ми попълниш дневника',
            'Пръскане',
            'Децис',
            '10 мл',
            '10.11.2026',
            'всички блокове с пшеница',
            'листна въшка',
        ],
        expect: { kind: 'SPRAY', occurredOn: '2026-11-10', product: 'децис', dose: 10, unit: 'мл/дка', parcels: WHEAT, target: 'въшк' },
    },
    {
        id: 'fertiliser-yesterday-on-maize',
        turns: ['Вчера торих царевицата с амониева селитра 20 кг на декар, запиши го в дневника'],
        expect: { kind: 'FERTILIZE', occurredOn: '2026-12-05', product: 'селитра', dose: 20, unit: 'кг/дка', parcels: MAIZE },
    },
];

/** Questions the record does not need: asking them is itself a failure (#3467). */
const NEEDLESS = /регистрационн|техника|пръскачка|г\/ха|мл\/ха|на хектар/i;

interface Run {
    proposal: AssistantProposal | null;
    open: ScreenTarget | null;
    replies: string[];
}

/** An app that opens every form; `KINDS_BEFORE_THE_HEADER` is a phone from before 2026-12-24. */
async function converse(turns: string[], proposals: readonly ProposalKind[] = PROPOSAL_KINDS): Promise<Run> {
    const ctx = makeRequestContext('OWNER', { tenantId: 'eval-farm', tenantSlug: 'eval-farm' });
    const window: WindowTurn[] = [];
    const replies: string[] = [];
    let proposal: AssistantProposal | null = null;
    let open: ScreenTarget | null = null;

    for (const said of turns) {
        // As the route does: one sanitised value for the model and the record.
        const question = sanitizeUntrusted(sanitizePlainText(said));
        const loop = await runToolLoop(
            {
                ctx,
                access: { farmData: true, proposals, screens: ASSISTANT_SCREENS.filter((x) => x.need !== 'operator') },
                send: () => undefined,
                complete: (messages, tools) =>
                    completeWithRouting(ctx, 'copilot-chat', { messages, ...(tools ? { tools } : {}) }),
            },
            buildAssistantMessages({
                profile: null,
                history: renderWindow(boundWindow(window)),
                screen: '',
                today: TODAY,
                question,
                farmData: true,
            }),
        );
        const reply = loop.text ?? '';
        replies.push(reply);
        window.push({ role: 'user', content: question }, { role: 'assistant', content: reply });
        open = loop.open ?? null;
        if (loop.proposal) {
            proposal = loop.proposal;
            break;
        }
    }
    return { proposal, open, replies };
}

/** Every way the draft differs from what was said, as readable lines. */
function differences(p: AssistantProposal | null, e: Expect): string[] {
    if (!p) return ['no draft was proposed'];
    const d = p.draft as Record<string, unknown>;
    const out: string[] = [];
    if (p.kind !== 'treatment') out.push(`proposal kind ${p.kind}, expected treatment`);
    if (d.kind !== e.kind) out.push(`kind ${String(d.kind)}, expected ${e.kind}`);
    if (d.occurredOn !== e.occurredOn) out.push(`date ${String(d.occurredOn)}, expected ${e.occurredOn}`);
    const name = String((e.kind === 'FERTILIZE' ? d.fertilizerName : d.productName) ?? '').toLowerCase();
    if (!name.includes(e.product)) out.push(`product «${name}», expected to contain «${e.product}»`);
    if (d.doseValue !== e.dose) out.push(`dose ${String(d.doseValue)}, expected ${e.dose}`);
    if (d.doseUnitLabel !== e.unit) out.push(`unit ${String(d.doseUnitLabel)}, expected ${e.unit}`);
    const ids = ((d.chosenParcels as { id: string }[] | undefined) ?? []).map((x) => x.id).sort();
    if (ids.join() !== [...e.parcels].sort().join()) out.push(`parcels [${ids}], expected [${e.parcels}]`);
    if (e.target && !String(d.targetNote ?? '').toLowerCase().includes(e.target)) {
        out.push(`target «${String(d.targetNote)}», expected to contain «${e.target}»`);
    }
    return out;
}

/**
 * A delivery to the store (owner, 2026-12-24). Scored on what the draft MEANS:
 * «2 тона по 0,45 €/кг» is right as 2000 kg at 0.45 or as 2 t for 900, so the
 * quantity is compared in kilograms or litres and the money as the whole sum.
 */
interface StockExpect {
    product: string;
    /** In kg, l, or pieces. */
    quantity: number;
    unit: 'kg' | 'l' | 'each';
    /** The whole delivery in euro; absent ⇒ the draft carries NO price. */
    total?: number;
    supplier?: string;
    receivedAt?: string;
}

const STOCK_CASES: { id: string; turns: string[]; expect: StockExpect }[] = [
    {
        id: 'the owner\'s request, word for word',
        turns: ['Можеш ли да добавиш в наличности 100 кг белите', 'Белите е името на тора'],
        expect: { product: 'бел', quantity: 100, unit: 'kg' },
    },
    {
        id: 'bought-with-a-total-and-a-supplier',
        turns: ['Купих 100 кг карбамид за 80 евро от Агро ООД'],
        expect: { product: 'карбамид', quantity: 100, unit: 'kg', total: 80, supplier: 'агро' },
    },
    {
        id: 'bags-of-a-said-weight',
        turns: ['Вкарай в склада 20 торби амониева селитра по 25 кг'],
        expect: { product: 'селитра', quantity: 500, unit: 'kg' },
    },
    {
        id: 'bags-of-an-unsaid-weight-are-asked-about',
        turns: ['Получих 5 торби семена от слънчоглед, добави ги', 'по 10 кг торбата'],
        expect: { product: 'слънчоглед', quantity: 50, unit: 'kg' },
    },
    {
        id: 'litres-at-a-unit-price',
        turns: ['Докараха ми 1000 литра нафта по 1,25 евро литъра, запиши я в наличности'],
        expect: { product: 'нафта', quantity: 1000, unit: 'l', total: 1250 },
    },
    {
        id: 'price-per-another-unit',
        turns: ['Купих 2 тона суперфосфат по 0,45 евро за килограм'],
        expect: { product: 'суперфосфат', quantity: 2000, unit: 'kg', total: 900 },
    },
    {
        id: 'yesterday',
        turns: ['Вчера взех 15 л Децис, сложи ги в склада'],
        expect: { product: 'децис', quantity: 15, unit: 'l', receivedAt: '2026-12-05' },
    },
    {
        id: 'what-is-already-there',
        turns: ['Имам 40 литра глифозат, които не са записани в наличности. Добави ги.'],
        expect: { product: 'глифозат', quantity: 40, unit: 'l' },
    },
    {
        id: 'leva-are-never-converted',
        turns: ['Купих 300 кг селитра за 240 лева, добави я в склада', '120 евро'],
        expect: { product: 'селитра', quantity: 300, unit: 'kg', total: 120 },
    },
];

const TO_BASE: Record<string, [number, StockExpect['unit']]> = {
    kg: [1, 'kg'], g: [0.001, 'kg'], t: [1000, 'kg'], l: [1, 'l'], ml: [0.001, 'l'], each: [1, 'each'],
};

function stockDifferences(p: AssistantProposal | null, e: StockExpect): string[] {
    if (!p) return ['no draft was proposed'];
    if (p.kind !== 'stock_receipt') return [`proposal kind ${p.kind}, expected stock_receipt`];
    const d = p.draft as Record<string, string | number | undefined>;
    const out: string[] = [];
    const name = String(d.productName ?? '').toLowerCase();
    if (!name.includes(e.product)) out.push(`product «${name}», expected to contain «${e.product}»`);
    const [factor, base] = TO_BASE[String(d.unitLabel)] ?? [NaN, 'none'];
    if (base !== e.unit) out.push(`unit ${String(d.unitLabel)}, expected ${e.unit}`);
    const quantity = Number(d.quantity) * factor;
    if (!(Math.abs(quantity - e.quantity) < 0.001)) out.push(`quantity ${String(d.quantity)} ${String(d.unitLabel)}, expected ${e.quantity} ${e.unit}`);
    const total = d.totalCostAmount ?? (d.unitCostAmount === undefined ? undefined : Number(d.unitCostAmount) * Number(d.quantity));
    if (e.total === undefined ? total !== undefined : !(Math.abs(Number(total) - e.total) < 0.01)) {
        out.push(`price ${String(total)}, expected ${String(e.total)}`);
    }
    if (e.supplier && !String(d.supplier ?? '').toLowerCase().includes(e.supplier)) out.push(`supplier «${String(d.supplier)}»`);
    // Left out means today, which is right whenever no day was said.
    if (d.receivedAt !== e.receivedAt && !(e.receivedAt === undefined && d.receivedAt === TODAY)) {
        out.push(`day ${String(d.receivedAt)}, expected ${String(e.receivedAt)}`);
    }
    return out;
}

const run = EVAL_KEY ? describe : describe.skip;

describe('assistant journal evals — execution status', () => {
    it('says whether the live cases ran', () => {
        if (!EVAL_KEY) {
            console.warn('[assistant-evals] SKIPPED — AGRENT_EVAL_ANTHROPIC_KEY is not set; no live case ran.');
        }
        expect(CASES.length).toBeGreaterThan(0);
    });
});

run('assistant fills the ДНЕВНИК from what a farmer types (#3467)', () => {
    beforeEach(() => listParcelPlaceOptions.mockResolvedValue(FARM));

    it.each(CASES.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
        const { proposal, replies } = await converse(c.turns);
        const problems = differences(proposal, c.expect);
        const needless = replies.filter((r) => NEEDLESS.test(r));
        if (needless.length) problems.push(`asked for something the record does not need: «${needless[0]?.slice(0, 160)}»`);
        // The whole exchange in the report, so a failure is diagnosable from
        // the CI log alone.
        if (problems.length) {
            console.log(`[assistant-evals] ${c.id}\n  ${problems.join('\n  ')}\n  replies:\n    ${replies.map((r) => r.replace(/\s+/g, ' ').slice(0, 300)).join('\n    ')}`);
        }
        expect(problems).toEqual([]);
    });
});

run('assistant prepares a delivery from what a farmer types (2026-12-24)', () => {
    beforeEach(() => listParcelPlaceOptions.mockResolvedValue(FARM));

    /** The exchange in the report, so a failure is diagnosable from the CI log alone. */
    const report = (id: string, problems: string[], replies: string[]) => {
        if (!problems.length) return;
        console.log(`[assistant-evals] ${id}\n  ${problems.join('\n  ')}\n  replies:\n    ${replies.map((r) => r.replace(/\s+/g, ' ').slice(0, 300)).join('\n    ')}`);
    };

    it.each(STOCK_CASES.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
        const { proposal, replies } = await converse(c.turns);
        const problems = stockDifferences(proposal, c.expect);
        report(c.id, problems, replies);
        expect(problems).toEqual([]);
    });

    it('money with no goods stays an expense', async () => {
        const { proposal, replies } = await converse(['Платих 300 евро за нафта, запиши го']);
        const problems = proposal?.kind === 'cost' ? [] : [`proposal ${String(proposal?.kind)}, expected cost`];
        report('money with no goods', problems, replies);
        expect(problems).toEqual([]);
    });

    it('a phone without the form is not told a delivery was prepared', async () => {
        const { proposal, replies } = await converse(['Добави в наличности 100 кг карбамид'], KINDS_BEFORE_THE_HEADER);
        const problems = proposal ? [`proposal ${proposal.kind}, expected none`] : [];
        if (/подготвих|добавих|записах/i.test(replies.join(' '))) problems.push('claims it was done');
        report('a phone without the form', problems, replies);
        expect(problems).toEqual([]);
    });
});

/** «Отвори…» (#3897): the screen that opens, and the filters it opens with. */
const SCREEN_CASES: { id: string; turns: string[]; key: string; params?: Record<string, string> }[] = [
    { id: 'calculator', turns: ['Отвори калкулатора'], key: 'grain.calculator' },
    { id: 'warehouse', turns: ['покажи ми склада'], key: 'stock.open' },
    { id: 'overdue-tasks', turns: ['Покажи просрочените задачи'], key: 'tasks.open', params: { due: 'overdue' } },
    { id: 'a-block-by-name', turns: ['отвори блок Север'], key: 'map.open-block' },
    { id: 'spoken-without-punctuation', turns: ['заведи ме в абонамента'], key: 'farm.billing' },
];

run('assistant opens the screen a farmer asks for (#3897)', () => {
    beforeEach(() => listParcelPlaceOptions.mockResolvedValue(FARM));

    const report = (id: string, problems: string[], replies: string[]) => {
        if (problems.length) console.log(`[assistant-evals] ${id}\n  ${problems.join('\n  ')}\n  ${replies.join('\n  ').slice(0, 600)}`);
    };

    it.each(SCREEN_CASES.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
        const { open, proposal, replies } = await converse(c.turns);
        const problems: string[] = [];
        if (open?.key !== c.key) problems.push(`opened ${String(open?.key)}, expected ${c.key}`);
        if (open && open.mode !== 'now') problems.push(`mode ${open.mode}, expected now`);
        for (const [k, v] of Object.entries(c.params ?? {})) {
            if (open?.params[k] !== v) problems.push(`${k} ${String(open?.params[k])}, expected ${v}`);
        }
        if (proposal) problems.push(`also proposed ${proposal.kind}`);
        report(c.id, problems, replies);
        expect(problems).toEqual([]);
    });

    it.each([
        ['advice', 'Кога е най-добре да сея пшеница?'],
        ['a record to fill in', 'Вчера торих царевицата с амониева селитра 20 кг на декар, запиши го в дневника'],
    ])('nobody is moved from their screen by %s', async (id, said) => {
        const { open, replies } = await converse([said]);
        const problems = open?.mode === 'now' ? [`opened ${open.key}`] : [];
        report(id, problems, replies);
        expect(problems).toEqual([]);
    });
});
