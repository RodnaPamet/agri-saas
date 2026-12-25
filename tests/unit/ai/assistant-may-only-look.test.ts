/**
 * Somebody who may only look at a farm is told so at once (#3945). They used
 * to be asked for the dose and the pest, shown a filled form, and refused only
 * when they saved it.
 */
jest.mock('@/app-layer/ai/assistant/stage-timing-store', () => ({ recordStageTiming: jest.fn() }));
jest.mock('@/app-layer/usecases/modules', () => ({
    ...jest.requireActual('@/app-layer/usecases/modules'),
    assertModuleEnabled: jest.fn().mockResolvedValue(undefined),
}));
const listParcelPlaceOptions = jest.fn().mockResolvedValue([]);
jest.mock('@/app-layer/usecases/parcel', () => ({
    ...jest.requireActual('@/app-layer/usecases/parcel'),
    listParcelPlaceOptions: (...args: unknown[]) => listParcelPlaceOptions(...args),
}));

import { MAY_ONLY_LOOK } from '@/app-layer/ai/assistant/prepare-result';
import { MESSAGE_TARGETS, PROPOSAL_KINDS } from '@/app-layer/ai/assistant/propose';
import { buildAssistantMessages, mayOnlyLookContext } from '@/app-layer/ai/assistant/prompt';
import { runTool, type ToolAccess } from '@/app-layer/ai/assistant/tools';
import { makeRequestContext } from '../../helpers/make-context';

const ACCESS: ToolAccess = { farmData: true, proposals: PROPOSAL_KINDS, messages: MESSAGE_TARGETS };
const run = (role: 'READER' | 'AUDITOR' | 'EDITOR', tool: string, args: object) =>
    runTool(makeRequestContext(role), tool, JSON.stringify(args), ACCESS);

beforeEach(() => jest.clearAllMocks());

describe.each(['READER', 'AUDITOR'] as const)('%s', (role) => {
    it.each([
        ['propose_treatment', { kind: 'SPRAY', productName: 'Децис' }],
        ['propose_cost_entry', { category: 'FUEL', amount: 300 }],
        ['propose_task', { title: 'Оран' }],
        ['propose_message', { target: 'listing', text: 'Още ли е свободна?', crop: 'царевица' }],
    ])('is told by %s, and asked for nothing', async (tool, args) => {
        const out = await run(role, tool, args);
        expect(out).toMatchObject({ ok: true, proposal: null });
        expect(JSON.parse(out.content)).toEqual({ prepared: false, note: MAY_ONLY_LOOK });
        expect(listParcelPlaceOptions).not.toHaveBeenCalled();
    });
});

it('somebody who may write is asked for what is missing, as before', async () => {
    const out = await run('EDITOR', 'propose_treatment', { kind: 'SPRAY', productName: 'Децис' });
    expect(JSON.parse(out.content).missing).toEqual(expect.arrayContaining(['dose']));
});

it('the model is told before it asks anything, and the system part stays the same for everybody', () => {
    const build = (mayOnlyLook: boolean) =>
        buildAssistantMessages({
            profile: null, history: '', screen: '', today: '2026-12-09', question: 'Запиши пръскане', farmData: true, mayOnlyLook,
        });
    const [reader, writer] = [build(true), build(false)];
    expect(reader.map((m) => m.content)).toContain(mayOnlyLookContext());
    expect(writer.map((m) => m.content)).not.toContain(mayOnlyLookContext());
    expect(reader[0]).toEqual(writer[0]);
    // The question stays last.
    expect(reader.at(-1)?.content).toBe('Запиши пръскане');
});
