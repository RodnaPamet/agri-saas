/**
 * The assistant's conversation on the website, one turn per question (#3903).
 *
 * A turn is not over at `halt`: `done` still says whether something was left
 * out of the answer, and that has to be shown too (#2649).
 */
import type { AssistantAnswerEvent, AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import type { Refused } from '@/components/assistant/RefusalNotice';

export interface AssistantTurn {
    readonly id: string;
    readonly question: string;
    readonly state: 'thinking' | 'reading' | 'writing' | 'over';
    /** Provisional until `answer` replaces it. */
    readonly text: string;
    readonly answer?: AssistantAnswerEvent;
    /** Why there is no answer, or why the one above is not whole. */
    readonly notes: readonly string[];
    readonly halted?: string;
    /** It ended with neither an answer nor a reason, or the person ended it. */
    readonly failed?: 'interrupted' | 'no-answer' | 'stopped' | 'not-kept';
    /** The server could not continue the earlier conversation and began this one. */
    readonly notContinued?: boolean;
    /** The server did not take the question. */
    readonly refused?: Refused;
    /** Its page was not opened by itself: the button waits for the person. */
    readonly held?: boolean;
    /** The prepared forms already opened, so the same one is not saved twice. */
    readonly opened?: readonly string[];
}

export const newTurn = (id: string, question: string): AssistantTurn => ({
    id,
    question,
    state: 'thinking',
    text: '',
    notes: [],
});

/** The sentences this page adds itself, for what `done` alone says. */
export interface DoneWords {
    readonly truncated: string;
    readonly partial: string;
}

export function afterEvent(turn: AssistantTurn, event: AssistantStreamEvent, words: DoneWords): AssistantTurn {
    switch (event.type) {
        case 'thinking':
            return { ...turn, state: 'thinking' };
        case 'tool_call':
            return { ...turn, state: 'reading' };
        case 'tool_result':
            return { ...turn, state: 'writing' };
        case 'answer_delta':
            // `restarted`: what was shown so far is wrong, not incomplete.
            return { ...turn, state: 'writing', text: event.restarted ? event.text : turn.text + event.text };
        case 'answer':
            return { ...turn, state: 'writing', text: event.text, answer: event };
        case 'refusal':
            // Nothing of an answer that was withheld may stay on the screen.
            return { ...turn, state: 'over', text: '', answer: undefined, notes: [event.message] };
        case 'halt':
            return { ...turn, halted: event.code, notes: [...turn.notes, event.message] };
        case 'done': {
            const notes = [...turn.notes];
            // The halt may have said it already.
            if (event.partialAny && turn.halted !== 'ASSISTANT_PARTIAL_DATA') notes.push(words.partial);
            if (event.truncatedAny && turn.halted !== 'ASSISTANT_TRUNCATED_RESULT') notes.push(words.truncated);
            return finish({ ...turn, notes }, 'no-answer');
        }
        default:
            return turn;
    }
}

/** The stream closed. With nothing to show for it, the turn says so. */
export function finish(turn: AssistantTurn, failed: 'interrupted' | 'no-answer'): AssistantTurn {
    if (turn.state === 'over') return turn;
    const empty = turn.answer === undefined && turn.halted === undefined;
    return { ...turn, state: 'over', ...(empty ? { text: '', failed } : {}) };
}

/** One stored turn, as `/api/account/assistant-conversations/{id}` gives it. */
export interface PastTurn {
    readonly role: 'user' | 'assistant';
    /** Null when the server could not read it. */
    readonly text: string | null;
}

/**
 * A stored conversation as turns (#3903). Words only: its pages, forms and files
 * were never kept, so nothing of it can be opened or sent again.
 */
export function pastTurns(
    id: string,
    items: readonly PastTurn[],
    words: { readonly unreadable: string; readonly earlierQuestion: string },
): AssistantTurn[] {
    const turns: AssistantTurn[] = [];
    const add = (question: string, rest: Partial<AssistantTurn>) =>
        turns.push({ ...newTurn(`${id}:${turns.length}`, question), state: 'over', ...rest });
    for (const { role, text } of items) {
        const said = text ?? words.unreadable;
        const last = turns.at(-1);
        if (role === 'user') add(said, { failed: 'not-kept' });
        else if (last?.failed === 'not-kept') turns[turns.length - 1] = { ...last, text: said, failed: undefined };
        // The oldest turns are left out of a long one, and its question with them.
        else add(words.earlierQuestion, { text: said });
    }
    return turns;
}
