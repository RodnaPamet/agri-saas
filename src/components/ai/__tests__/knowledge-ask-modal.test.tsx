/**
 * The knowledge ask box: what a farmer is told about an answer, and the two
 * buttons that count whether it helped (A5.2). The buttons send an event name
 * and nothing else; that is the privacy claim, so it is asserted on the call.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantContext: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), back: jest.fn(), forward: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/knowledge',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/components/ai/ai-consent', () => ({
    useAiConsentGate: () => ({ ensure: async () => true, dialog: null }),
}));
const mockPost = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiPost: (...a: unknown[]) => mockPost(...a),
}));
const mockRecord = jest.fn();
let mockTelemetryOn = true;
jest.mock('@/lib/telemetry/usage-client', () => ({
    recordUsageEvent: (...a: unknown[]) => mockRecord(...a),
    isUsageTelemetryEnabled: () => mockTelemetryOn,
}));

import { KnowledgeAskModal } from '@/app/t/[tenantSlug]/(app)/knowledge/KnowledgeAskModal';
import { restoreViewport, setViewport } from '../../../../tests/rendered/viewport';
import en from '../../../../messages/en/app.json';

const copy = en.knowledge.ask;
const SOURCE = { id: 's1', source: 'Agronomy desk', sourceType: 'EXTERNAL', language: 'bg' };
const ANSWER = { answer: 'Harvest when dry [1].', sources: [SOURCE], intent: 'general', disclaimer: 'Follow the label.' };

afterEach(() => {
    restoreViewport();
    mockPost.mockReset();
    mockRecord.mockReset();
    mockTelemetryOn = true;
});

async function ask(response: object) {
    mockPost.mockResolvedValue(response);
    render(<KnowledgeAskModal trigger={<button type="button">open</button>} />);
    fireEvent.click(screen.getByText('open'));
    await userEvent.type(await screen.findByLabelText(copy.queryLabel), 'When to harvest?');
    fireEvent.click(screen.getByRole('button', { name: copy.submit }));
    await screen.findByText(/.+/, { selector: '#knowledge-ask-disclaimer' });
}

describe.each(['mobile', 'desktop'] as const)('on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it.each([
        ['usefulYes', 'knowledge_answer_useful'],
        ['usefulNo', 'knowledge_answer_not_useful'],
    ] as const)('%s is counted once, with no text of the question or the answer', async (button, event) => {
        await ask(ANSWER);
        fireEvent.click(screen.getByRole('button', { name: copy[button] }));
        expect(mockRecord.mock.calls).toEqual([['acme', event]]);
        expect(screen.getByText(copy.usefulThanks)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: copy.usefulYes })).not.toBeInTheDocument();
    });

    it('a new question can be judged again', async () => {
        await ask(ANSWER);
        fireEvent.click(screen.getByRole('button', { name: copy.usefulNo }));
        fireEvent.click(screen.getByRole('button', { name: copy.submit }));
        expect(await screen.findByRole('button', { name: copy.usefulYes })).toBeInTheDocument();
    });

    it('says when only the words of the question were searched', async () => {
        await ask({ ...ANSWER, searchMode: 'keyword' });
        expect(screen.getByText(copy.keywordOnly)).toBeInTheDocument();
    });

    it('says nothing about the search when it was the usual one', async () => {
        await ask({ ...ANSWER, searchMode: 'hybrid' });
        expect(screen.queryByText(copy.keywordOnly)).not.toBeInTheDocument();
    });

    it('asks nothing under an answer that found nothing', async () => {
        await ask({ ...ANSWER, sources: [] });
        expect(screen.getByText(copy.noResultsTitle)).toBeInTheDocument();
        expect(screen.queryByText(copy.usefulQuestion)).not.toBeInTheDocument();
    });

    it('asks nothing while a tap would not be recorded, and still shows the answer', async () => {
        mockTelemetryOn = false;
        await ask(ANSWER);
        expect(screen.getByText(ANSWER.answer)).toBeInTheDocument();
        expect(screen.queryByText(copy.usefulQuestion)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: copy.usefulYes })).not.toBeInTheDocument();
    });
});
