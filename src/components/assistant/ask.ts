/**
 * One question to the assistant, and its answer as it arrives (#3903).
 *
 * A plain `fetch` and not `EventSource`: the question is a POST. The events
 * and what they mean are in `stream-events.ts`.
 */
import type { AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import { ApiClientError, parseApiError, parseRetryAfterSeconds } from '@/lib/api-client';
import { DAILY_FORMS } from '@/lib/assistant/daily-forms';
import type { AssistantPageContext } from '@/lib/assistant/page-context';
import { PAGE_FORMS } from '@/lib/assistant/page-forms';

/**
 * What the website can open filled: the day's records and its own page forms,
 * each of an answer's.
 * The forms that the phone alone has are not named, so the server never says
 * it prepared one here.
 */
export const OPENS = ['several', 'files', 'replies', ...DAILY_FORMS, ...PAGE_FORMS.map((form) => `page_form.${form}`)].join(',');

export interface AssistantQuestion {
    readonly question: string;
    readonly pageContext?: AssistantPageContext;
    readonly conversationId?: string;
}

/** The whole events of what has arrived, and the piece of one still coming. */
export function readEvents(buffer: string): { events: AssistantStreamEvent[]; rest: string } {
    const frames = buffer.replace(/\r\n/g, '\n').split('\n\n');
    const rest = frames.pop() ?? '';
    const events = frames.flatMap((frame) => {
        const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
        // A heartbeat has no data.
        if (data === '') return [];
        try {
            return [JSON.parse(data) as AssistantStreamEvent];
        } catch {
            return [];
        }
    });
    return { events, rest };
}

export async function* askAssistant(
    farmSlug: string,
    question: AssistantQuestion,
    signal: AbortSignal,
): AsyncGenerator<AssistantStreamEvent> {
    const res = await fetch(`/api/t/${farmSlug}/assistant/stream`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Agrent-Proposals': OPENS,
            'X-Agrent-Actions': 'web',
        },
        body: JSON.stringify(question),
        signal,
    });
    if (!res.ok) {
        const { code, message, details, requestId } = await parseApiError(res);
        throw new ApiClientError(message ?? '', code, res.status, details, requestId, parseRetryAfterSeconds(res));
    }
    if (res.body === null) return;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value, { stream: !done });
            const { events, rest } = readEvents(done ? `${buffer}\n\n` : buffer);
            buffer = rest;
            yield* events;
            if (done) return;
        }
    } finally {
        // A stream left open keeps the model working for nobody.
        reader.cancel().catch(() => undefined);
    }
}
