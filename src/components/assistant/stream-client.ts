/**
 * One question to the assistant, and its answer as it arrives (#3903).
 *
 * The server's rules for reading the stream are in
 * `src/app-layer/ai/assistant/stream-events.ts`. The ones a reader gets wrong:
 * `answer.text` REPLACES the pieces before it, a piece that says `restarted`
 * throws them away, and `done` still comes after a `halt`, with the two facts
 * a person must be told.
 *
 * Prepared forms may be in an answer. Nothing is shown for them yet, so they
 * are not read.
 */
import type { AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import type { PageContext } from '@/app-layer/schemas/assistant';
import { parseApiError, parseRetryAfterSeconds } from '@/lib/api-client';

/** The longest question the server takes. */
export const MAX_QUESTION_CHARS = 2000;

/**
 * The server says something at least every 25 seconds. After two missed
 * heartbeats the connection is dead, though the browser may not notice for
 * many minutes.
 */
export const SILENCE_MS = 60_000;

type EventOf<T extends AssistantStreamEvent['type']> = Extract<AssistantStreamEvent, { type: T }>;

/** An advert. `safetyWording`, when there is one, must be shown with it by law. */
export type AssistantPromotion = Pick<
    NonNullable<EventOf<'answer'>['promotions']>[number],
    'id' | 'company' | 'product' | 'details' | 'validTo' | 'safetyWording'
>;

/** A record the answer speaks of. `route` is inside the farm. */
export type AssistantLink = NonNullable<EventOf<'answer'>['links']>[number];

/** A screen the person asked for, or one of several they may have meant. */
export type AssistantScreen = NonNullable<EventOf<'answer'>['open']>;

/** A diary PDF the farm can make. Nothing is made until somebody asks its route for it. */
export type AssistantDocument = NonNullable<EventOf<'answer'>['document']>;

/** The server's own word on how it ended, `message` in the reader's language. */
export type AssistantNotice = EventOf<'refusal' | 'halt'>;

/** Why there is no answer, or only a part, when the server did not say it in the stream. */
export type AssistantProblem =
    | { readonly kind: 'signed-out' | 'consent' | 'switched-off' | 'offline' | 'interrupted' }
    | { readonly kind: 'too-many'; readonly seconds: number }
    /**
     * Any other refusal. The code and not the server's sentence, which is
     * English whenever the server has no translation at hand.
     */
    | { readonly kind: 'refused'; readonly code: string };

export interface AssistantAnswer {
    /** Everything but `running` is final. */
    readonly status: 'running' | 'done' | 'stopped' | 'failed';
    /** Empty until the first words. Provisional while `running`. */
    readonly text: string;
    readonly promotions: readonly AssistantPromotion[];
    readonly links: readonly AssistantLink[];
    readonly open: AssistantScreen | null;
    readonly choices: readonly AssistantScreen[];
    readonly document: AssistantDocument | null;
    readonly notice: AssistantNotice | null;
    /** The answer used a part of a result that was too long. */
    readonly truncatedAny: boolean;
    /** Some of the farm's records were not looked at. */
    readonly partialAny: boolean;
    /** Set exactly when `failed`. */
    readonly problem: AssistantProblem | null;
}

/** All that comes with the text, and goes with it when a refusal takes its place. */
const NOTHING_SAID = { text: '', promotions: [], links: [], open: null, choices: [], document: null } as const;

export const NO_ANSWER_YET: AssistantAnswer = {
    ...NOTHING_SAID,
    status: 'running',
    notice: null,
    truncatedAny: false,
    partialAny: false,
    problem: null,
};

export interface AssistantQuestion {
    readonly tenantSlug: string;
    readonly question: string;
    readonly conversationId?: string;
    readonly pageContext?: PageContext;
}

export interface AssistantListener {
    /** The conversation the server filed this under. It may not be the one sent. */
    onConversation(conversationId: string): void;
    onAnswer(answer: AssistantAnswer): void;
}

/**
 * Ask, and hear the answer until it is final. Never throws: every way it can
 * go wrong is a `problem`. The function returned stops it, and after that the
 * listener hears nothing more, whatever is still on its way.
 */
export function askAssistant(ask: AssistantQuestion, listener: AssistantListener): () => void {
    const controller = new AbortController();
    let stopped = false;
    let answer = NO_ANSWER_YET;
    /** The next piece expected, and whether one before it was lost. */
    let nextSeq = 0;
    let missed = false;
    /** The final text, a refusal or a halt came: later pieces are not wanted. */
    let settled = false;

    const show = (change: Partial<AssistantAnswer>): void => {
        if (stopped) return;
        answer = { ...answer, ...change };
        listener.onAnswer(answer);
    };
    const fail = (problem: AssistantProblem): void => show({ status: 'failed', problem });

    /** Take one event. True when the server has finished. */
    const take = (event: AssistantStreamEvent): boolean => {
        switch (event.type) {
            case 'conversation':
                listener.onConversation(event.conversationId);
                return false;
            case 'answer_delta':
                if (settled) return false;
                if (event.restarted) missed = false;
                else if (event.seq !== nextSeq) missed = true;
                nextSeq = event.seq + 1;
                // Better a text that stops than one with a hole in it. The
                // whole of it comes with `answer`.
                if (!missed) show({ text: event.restarted ? event.text : answer.text + event.text });
                return false;
            case 'answer':
                settled = true;
                show({
                    text: event.text,
                    // One that came without the field at all could be missing
                    // wording the law requires, so it is not shown.
                    promotions: (event.promotions ?? []).filter((p) => p.safetyWording !== undefined),
                    links: event.links ?? [],
                    open: event.open ?? null,
                    choices: event.choices ?? [],
                    document: event.document ?? null,
                });
                return false;
            case 'refusal':
                settled = true;
                show({ ...NOTHING_SAID, notice: event });
                return false;
            case 'halt':
                settled = true;
                show({ notice: event });
                return false;
            case 'done':
                if (settled) {
                    show({ status: 'done', truncatedAny: event.truncatedAny, partialAny: event.partialAny });
                } else {
                    fail({ kind: 'interrupted' });
                }
                return true;
            default:
                // `thinking`, the tools, and events newer than this page.
                return false;
        }
    };

    let silence: ReturnType<typeof setTimeout> | undefined;
    const heard = (): void => {
        clearTimeout(silence);
        silence = setTimeout(() => controller.abort(), SILENCE_MS);
    };

    const run = async (): Promise<void> => {
        heard();
        let res: Response;
        try {
            res = await fetch(`/api/t/${encodeURIComponent(ask.tenantSlug)}/assistant/stream`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    // The forms this page can open: none yet. Without the
                    // header the server would offer three.
                    'X-Agrent-Proposals': 'several',
                    // Every screen that has a web page. Without the header the
                    // assistant is not given the tool that opens one.
                    'X-Agrent-Actions': 'web',
                },
                body: JSON.stringify({
                    question: ask.question,
                    conversationId: ask.conversationId,
                    pageContext: ask.pageContext,
                }),
                signal: controller.signal,
            });
        } catch {
            fail({ kind: controller.signal.aborted ? 'interrupted' : 'offline' });
            return;
        }
        if (!res.ok) {
            fail(await problemOf(res));
            return;
        }
        try {
            const reader = res.body?.getReader();
            // `stream: true` keeps the first half of a Cyrillic letter until
            // the second arrives.
            const decoder = new TextDecoder();
            let rest = '';
            while (reader) {
                const { done, value } = await reader.read();
                if (done || stopped) break;
                heard();
                const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
                rest = lines.pop() ?? '';
                for (const line of lines) {
                    const event = eventIn(line);
                    if (event && take(event)) return;
                }
            }
        } catch {
            // The connection went. Said below, with a stream that just ended.
        }
        // A refusal says it all. After anything else, a halt too, the two facts
        // that come with `done` were lost, and the person must hear of it.
        if (answer.notice?.type === 'refusal') show({ status: 'done' });
        else fail({ kind: 'interrupted' });
    };
    void run().finally(() => clearTimeout(silence));

    return () => {
        stopped = true;
        controller.abort();
    };
}

/** The event on a line, which is always whole: JSON has no bare line break. */
function eventIn(line: string): AssistantStreamEvent | null {
    // Everything else is a heartbeat (`: hb`) or the blank line between two.
    if (!line.startsWith('data:')) return null;
    try {
        return JSON.parse(line.slice('data:'.length)) as AssistantStreamEvent | null;
    } catch {
        return null;
    }
}

async function problemOf(res: Response): Promise<AssistantProblem> {
    // Also clears the page's «already agreed» when consent is what is missing.
    const { code } = await parseApiError(res);
    if (res.status === 401) return { kind: 'signed-out' };
    if (res.status === 404) return { kind: 'switched-off' };
    if (res.status === 429) return { kind: 'too-many', seconds: parseRetryAfterSeconds(res) ?? 60 };
    if (code === 'AI_CONSENT_REQUIRED') return { kind: 'consent' };
    return { kind: 'refused', code };
}
