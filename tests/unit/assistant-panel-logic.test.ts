/**
 * The website assistant's logic without its window (#3903): reading the
 * stream, what a turn shows, the page it says it is on, and Markdown.
 */
jest.mock('@/app-layer/ai/assistant/stage-timing-store', () => ({ recordStageTiming: jest.fn() }));

import { answerBlocks, boldParts } from '@/components/assistant/answer-blocks';
import { readEvents } from '@/components/assistant/ask';
import { requestFor } from '@/components/assistant/download-document';
import { afterEvent, finish, newTurn, type AssistantTurn } from '@/components/assistant/turns';
import type { AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import { sseFormat } from '@/app-layer/ai/assistant/stream-events';
import { PageContextSchema } from '@/app-layer/schemas/assistant';
import { pageContextFor } from '@/lib/assistant/page-context';

const WORDS = { truncated: 'cut', partial: 'part' };
const after = (...events: AssistantStreamEvent[]): AssistantTurn =>
    events.reduce((turn, event) => afterEvent(turn, event, WORDS), newTurn('t1', 'Q'));
const done = (truncatedAny = false, partialAny = false): AssistantStreamEvent => ({ type: 'done', truncatedAny, partialAny });

describe('reading the stream', () => {
    const delta: AssistantStreamEvent = { type: 'answer_delta', text: 'Имате три задачи.', seq: 0 };

    it('reads what the server writes, however it is cut', () => {
        const whole = `: heartbeat\n\n${sseFormat({ type: 'thinking' })}${sseFormat(delta)}`;
        for (let cut = 0; cut <= whole.length; cut += 1) {
            const first = readEvents(whole.slice(0, cut));
            const second = readEvents(first.rest + whole.slice(cut));
            expect([...first.events, ...second.events]).toEqual([{ type: 'thinking' }, delta]);
            expect(second.rest).toBe('');
        }
    });

    it('passes over an event it cannot read', () => {
        expect(readEvents('data: {broken\n\ndata: {"type":"thinking"}\n\n').events).toEqual([{ type: 'thinking' }]);
    });
});

describe('a turn', () => {
    it('shows the answer as it is written, and then the whole one in its place', () => {
        const writing = after({ type: 'answer_delta', text: 'Имате ', seq: 0 }, { type: 'answer_delta', text: 'три', seq: 1 });
        expect(writing.text).toBe('Имате три');
        expect(afterEvent(writing, { type: 'answer', text: 'Имате четири.' }, WORDS).text).toBe('Имате четири.');
    });

    it('starts over when the server did', () => {
        expect(
            after({ type: 'answer_delta', text: 'Грешно', seq: 0 }, { type: 'answer_delta', text: 'Вярно', seq: 1, restarted: true }).text,
        ).toBe('Вярно');
    });

    it('takes back what was shown of an answer that is refused', () => {
        const refused = after({ type: 'answer_delta', text: 'Част', seq: 0 }, { type: 'refusal', code: 'ASSISTANT_EGRESS_BLOCKED', message: 'Спрях.' });
        expect(refused).toMatchObject({ text: '', notes: ['Спрях.'], state: 'over' });
        expect(refused.failed).toBeUndefined();
    });

    it('goes on after a halt, and says what `done` says was left out (#2649)', () => {
        const halted = after({ type: 'answer', text: 'A' }, { type: 'halt', code: 'ASSISTANT_TIME_BUDGET', message: 'Спрях.' }, done(true, true));
        expect(halted.notes).toEqual(['Спрях.', 'part', 'cut']);
        expect(halted.state).toBe('over');
    });

    it('does not say the same thing twice', () => {
        expect(after({ type: 'answer', text: 'A' }, { type: 'halt', code: 'ASSISTANT_PARTIAL_DATA', message: 'Непълен.' }, done(false, true)).notes).toEqual(['Непълен.']);
        expect(after({ type: 'answer', text: 'A' }, { type: 'halt', code: 'ASSISTANT_TRUNCATED_RESULT', message: 'Дълъг.' }, done(true)).notes).toEqual(['Дълъг.']);
    });

    it('ends with a reason when nothing came', () => {
        expect(after(done()).failed).toBe('no-answer');
        // The connection went in the middle: half an answer is not one.
        const cut = finish(after({ type: 'answer_delta', text: 'Пол', seq: 0 }), 'interrupted');
        expect(cut).toMatchObject({ failed: 'interrupted', text: '', state: 'over' });
        // And an answer that did come stays.
        expect(finish(after({ type: 'answer', text: 'A' }), 'interrupted')).toMatchObject({ text: 'A', state: 'over' });
    });
});

describe('the page it asks from', () => {
    const accepted = (path: string, search = '') => {
        const page = pageContextFor(path, search);
        if (page !== undefined) expect(PageContextSchema.safeParse(page).success).toBe(true);
        return page;
    };

    it('names the page and not the farm', () => {
        expect(accepted('/t/acme/journal')).toEqual({ route: '/t/[tenantSlug]/journal' });
    });

    it('names the record the page shows', () => {
        expect(accepted('/t/acme/farm-tasks/tsk_1')).toEqual({
            route: '/t/[tenantSlug]/farm-tasks/[taskId]',
            selectedIds: ['tsk_1'],
        });
    });

    it('takes the page named in full over one with a record in its place', () => {
        const page = accepted('/t/acme/journal/calendar');
        expect(page?.selectedIds === undefined || page.route.endsWith(']')).toBe(true);
    });

    it('sends the filters and never what was typed in a search', () => {
        expect(accepted('/t/acme/farm-tasks', '?status=OPEN,DONE&q=Иван&search=abc&due=overdue&x=има интервал')?.filters).toEqual({
            status: 'OPEN,DONE',
            due: 'overdue',
        });
    });

    it('says nothing about an address it does not know', () => {
        expect(accepted('/t/acme/no/such/page')).toBeUndefined();
    });
});

describe('the answer\'s Markdown', () => {
    it('reads lists, headings and tables', () => {
        expect(answerBlocks('## Цени\nДнес:\n- пшеница\n- **рапица**\n\n1. първо\n2. второ\n---\n| Култура | Цена |\n|---|---|\n| Пшеница | 200 |')).toEqual([
            { kind: 'heading', text: 'Цени' },
            { kind: 'paragraph', text: 'Днес:' },
            { kind: 'bullets', items: ['пшеница', '**рапица**'] },
            { kind: 'numbered', items: ['първо', 'второ'] },
            { kind: 'table', header: ['Култура', 'Цена'], rows: [['Пшеница', '200']] },
        ]);
        expect(boldParts('Има **три** задачи')).toEqual([
            { text: 'Има ', bold: false },
            { text: 'три', bold: true },
            { text: ' задачи', bold: false },
        ]);
    });

    it('loses no word of a shape it does not know', () => {
        expect(answerBlocks('> цитат\n`код`')).toEqual([{ kind: 'paragraph', text: '> цитат\n`код`' }]);
    });
});

describe('a document it offers', () => {
    it('is asked for the way its own page does', () => {
        expect(requestFor('acme', { kind: 'farm-campaign', label: 'Д', campaign: '2025-2026' })).toEqual([
            '/api/t/acme/reports/campaign-diary?campaign=2025-2026',
            { method: 'POST' },
        ]);
        const [url, init] = requestFor('acme', { kind: 'block-register', label: 'Д', locationId: 'loc_1', from: '2026-01-01', to: '2026-02-01' });
        expect(url).toBe('/api/t/acme/locations/loc_1/farm-record');
        expect(JSON.parse(String(init.body))).toEqual({ from: '2026-01-01', to: '2026-02-01' });
        expect(requestFor('acme', { kind: 'treatment', label: 'Д', treatmentGroupId: 'g1' })[0]).toBe('/api/t/acme/journal/treatments/g1/farm-record');
    });
});
