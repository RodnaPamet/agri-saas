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
import type { AssistantProposal } from '@/app-layer/ai/assistant/propose';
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
    replies: string[];
}

async function converse(turns: string[]): Promise<Run> {
    const ctx = makeRequestContext('OWNER', { tenantId: 'eval-farm', tenantSlug: 'eval-farm' });
    const window: WindowTurn[] = [];
    const replies: string[] = [];
    let proposal: AssistantProposal | null = null;

    for (const said of turns) {
        // As the route does: one sanitised value for the model and the record.
        const question = sanitizeUntrusted(sanitizePlainText(said));
        const loop = await runToolLoop(
            {
                ctx,
                access: { farmData: true },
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
        if (loop.proposal) {
            proposal = loop.proposal;
            break;
        }
    }
    return { proposal, replies };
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
