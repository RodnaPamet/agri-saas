/**
 * Several things in one message (#3890).
 *
 * «Купих 100 кг селитра и 20 л глифозат» is two records. The loop kept only the
 * last prepared form, so the first one was lost without a word.
 */
jest.mock('@/app-layer/ai/assistant/stage-timing-store', () => ({ recordStageTiming: jest.fn() }));
jest.mock('@/lib/observability', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const runTool = jest.fn();
jest.mock('@/app-layer/ai/assistant/tools', () => {
    const real = jest.requireActual('@/app-layer/ai/assistant/tools');
    return { ...real, runTool: (...args: unknown[]) => runTool(...args) };
});

import { MAX_PREPARED_FORMS, MAX_TOOL_CALLS, runToolLoop } from '@/app-layer/ai/assistant/tool-loop';
import { ASSISTANT_TOOLS, preparesForm } from '@/app-layer/ai/assistant/tools';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' });

interface Sent { role: string; content: string; toolCallId?: string; toolCalls?: { id: string }[] }

let n = 0;
const buy = (productName: string) => ({
    id: `c${n++}`,
    name: 'propose_stock_receipt',
    arguments: JSON.stringify({ productName }),
});
const read = () => ({ id: `c${n++}`, name: 'list_farm_tasks', arguments: '{}' });

/** Plays the rounds, and returns what the last call to the model was given. */
async function play(rounds: unknown[][], severalForms: boolean) {
    const complete = jest.fn();
    for (const toolCalls of rounds) complete.mockResolvedValueOnce({ toolCalls });
    complete.mockResolvedValue({ text: 'Подготвих ги.' });
    const out = await runToolLoop(
        { ctx, access: { farmData: true, severalForms }, send: () => undefined, complete },
        [],
    );
    const messages = complete.mock.calls.at(-1)![0] as Sent[];
    return { out, results: messages.filter((m) => m.role === 'tool'), messages };
}

const names = (list: readonly { draft: Record<string, unknown> }[]) => list.map((p) => p.draft.productName);

beforeEach(() => {
    n = 0;
    runTool.mockReset();
    runTool.mockImplementation(async (_ctx: unknown, name: string, args: string) => ({
        ok: true,
        content: '{}',
        truncated: false,
        links: [],
        proposal: name === 'propose_stock_receipt' ? { kind: 'stock_receipt', draft: JSON.parse(args) } : null,
    }));
});

describe('an app that shows several forms', () => {
    it('gets every one in the order they were said, each with its own id', async () => {
        const { out } = await play([[buy('селитра'), buy('глифозат')]], true);
        expect(names(out.proposals)).toEqual(['селитра', 'глифозат']);
        expect(new Set(out.proposals.map((p) => p.id)).size).toBe(2);
        expect(out.proposal?.draft).toEqual({ productName: 'глифозат' });
        expect(out.halt).toBeNull();
    });

    it('collects them across rounds, and the same form twice is one', async () => {
        const { out } = await play([[buy('селитра')], [buy('селитра'), buy('глифозат')]], true);
        expect(names(out.proposals)).toEqual(['селитра', 'глифозат']);
    });

    it('five things fit, because a form is not counted as a read', async () => {
        const five = ['селитра', 'глифозат', 'семена', 'нафта', 'филтри'];
        const { out } = await play([[read(), ...five.map(buy)]], true);
        expect(five.length).toBeGreaterThan(MAX_TOOL_CALLS);
        expect(names(out.proposals)).toEqual(five);
        expect(out.halt).toBeNull();
    });

    it('stops at the most forms one message may have, and says it is incomplete', async () => {
        const many = Array.from({ length: MAX_PREPARED_FORMS + 1 }, (_, i) => buy(`торба ${i}`));
        const { out, results } = await play([many], true);
        expect(out.proposals).toHaveLength(MAX_PREPARED_FORMS);
        expect(out.halt).toBe('ASSISTANT_TOOL_BUDGET');
        expect(results.at(-1)!.content).toMatch(/^Not done/);
    });

    it('forms leave the limit on reads as it was', async () => {
        const reads = Array.from({ length: MAX_TOOL_CALLS + 1 }, read);
        const { out } = await play([[buy('селитра'), ...reads]], true);
        expect(runTool).toHaveBeenCalledTimes(1 + MAX_TOOL_CALLS);
        expect(out.halt).toBe('ASSISTANT_TOOL_BUDGET');
    });
});

describe('an app that shows one form', () => {
    it('gets the last, and the model is told the others are not shown', async () => {
        const { out, results } = await play([[buy('селитра'), buy('глифозат')]], false);
        expect(out.proposals).toEqual([]);
        expect(out.proposal?.draft).toEqual({ productName: 'глифозат' });
        expect(results[0]!.content).toBe('{}');
        expect(results[1]!.content).toContain('only the LAST form');
    });

    it('keeps the one limit for forms and reads together', async () => {
        const { out } = await play([Array.from({ length: MAX_TOOL_CALLS + 1 }, (_, i) => buy(`${i}`))], false);
        expect(runTool).toHaveBeenCalledTimes(MAX_TOOL_CALLS);
        expect(out.halt).toBe('ASSISTANT_TOOL_BUDGET');
    });
});

it('every call the model made has a result, also the ones that did not run', async () => {
    // A provider refuses a tool call with no result, so the person would get an
    // error instead of the part that was done.
    const { messages, results } = await play([Array.from({ length: MAX_TOOL_CALLS + 2 }, read)], true);
    const asked = messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.id);
    expect(asked).toHaveLength(MAX_TOOL_CALLS + 2);
    expect(results.map((r) => r.toolCallId)).toEqual(asked);
});

it('a form is told from a read by the tool itself', () => {
    const forms = Object.keys(ASSISTANT_TOOLS).filter(preparesForm);
    expect(forms).toContain('propose_stock_receipt');
    expect(forms).not.toContain('list_farm_tasks');
    expect(preparesForm('toString')).toBe(false);
});
