/**
 * Reading the assistant's answer (#3903). The frames are written by the
 * server's own `sseFormat`, so a change to the wire format fails here.
 * `tests/unit/ai/assistant-stream-route.test.ts` reads the real route with it.
 */
import { readFileSync } from 'fs';
import path from 'path';

import { openableChanges, openablePageForms, openableProposals, opensSeveralForms } from '@/app-layer/ai/assistant/openable-proposals';
import { screenClient } from '@/app-layer/ai/assistant/openable-screens';
import { sseFormat, type AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import {
    askAssistant,
    MAX_QUESTION_CHARS,
    SILENCE_MS,
    type AssistantAnswer,
} from '@/components/assistant/stream-client';
import { hasAgreedToAiThisPage, rememberAiConsentThisPage } from '@/lib/ai/ai-consent-memo';

const encoder = new TextEncoder();
const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>();
const realFetch = global.fetch;

beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
    global.fetch = realFetch;
    jest.useRealTimers();
});

const DONE: AssistantStreamEvent = { type: 'done', truncatedAny: false, partialAny: false };
const delta = (seq: number, text: string, restarted?: true): AssistantStreamEvent => ({
    type: 'answer_delta',
    seq,
    text,
    ...(restarted ? { restarted } : {}),
});
const bytesOf = (events: readonly AssistantStreamEvent[]) =>
    encoder.encode(`: connected\n\n${events.map(sseFormat).join(': hb\n\n')}`);

/** The bytes in these pieces, and then the end of the connection. */
function answersWith(...chunks: Uint8Array[]): void {
    fetchMock.mockResolvedValueOnce(
        new Response(
            new ReadableStream({
                start(controller) {
                    chunks.forEach((chunk) => controller.enqueue(chunk));
                    controller.close();
                },
            }),
        ),
    );
}

/** Ask, and hear everything until the answer is final. */
function heard(): Promise<{ all: AssistantAnswer[]; last: AssistantAnswer; conversations: string[] }> {
    const all: AssistantAnswer[] = [];
    const conversations: string[] = [];
    return new Promise((resolve) => {
        askAssistant(
            { tenantSlug: 'acme', question: 'Колко карбамид имам?' },
            {
                onConversation: (id) => conversations.push(id),
                onAnswer: (answer) => {
                    all.push(answer);
                    if (answer.status !== 'running') resolve({ all, last: answer, conversations });
                },
            },
        );
    });
}

const readEvents = (...events: AssistantStreamEvent[]) => {
    answersWith(bytesOf(events));
    return heard();
};

describe('what is asked', () => {
    it('sends the question, the conversation and the page, and offers no form', async () => {
        answersWith(bytesOf([{ type: 'answer', text: 'Да.' }, DONE]));
        await new Promise<void>((resolve) => {
            askAssistant(
                {
                    tenantSlug: 'acme',
                    question: 'Имам ли?',
                    conversationId: 'c1',
                    pageContext: { route: '/t/[tenantSlug]/journal' },
                },
                { onConversation: () => {}, onAnswer: (a) => a.status === 'done' && resolve() },
            );
        });
        const [url, init] = fetchMock.mock.calls[0]!;
        expect(url).toBe('/api/t/acme/assistant/stream');
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body as string)).toEqual({
            question: 'Имам ли?',
            conversationId: 'c1',
            pageContext: { route: '/t/[tenantSlug]/journal' },
        });
        const headers = new Headers(init.headers);
        // What the SERVER makes of the headers, not only what they say.
        expect(screenClient(headers.get('X-Agrent-Actions'))).toBe('web');
        const forms = headers.get('X-Agrent-Proposals');
        expect(forms).not.toBeNull();
        expect([...openableProposals(forms), ...openableChanges(forms), ...openablePageForms(forms)]).toEqual([]);
        expect(opensSeveralForms(forms)).toBe(true);
    });

    it('leaves out what there is none of: the server refuses a null', async () => {
        await readEvents({ type: 'answer', text: 'Да.' }, DONE);
        expect(Object.keys(JSON.parse(fetchMock.mock.calls[0]![1].body as string))).toEqual(['question']);
    });

    it('knows the server\'s own limit on a question', () => {
        const route = readFileSync(
            path.join(__dirname, '../../../src/app/api/t/[tenantSlug]/assistant/stream/route.ts'),
            'utf8',
        );
        expect(route).toContain(`question: z.string().min(1).max(${MAX_QUESTION_CHARS})`);
    });
});

describe('reading the stream', () => {
    const WHOLE: AssistantStreamEvent[] = [
        { type: 'conversation', conversationId: 'c1' },
        { type: 'thinking' },
        { type: 'tool_call', name: 'inventory' },
        { type: 'tool_result', name: 'inventory', ok: true, truncated: false },
        delta(0, 'Имате 3 т. '),
        delta(1, 'Щъркел. '),
        { type: 'answer', text: 'Имате 3 т. Щъркел. Край' },
        DONE,
    ];

    it('shows the pieces as they come, and then the whole answer in their place', async () => {
        const { all, last, conversations } = await readEvents(...WHOLE);
        expect(all.map((a) => a.text)).toEqual([
            'Имате 3 т. ',
            'Имате 3 т. Щъркел. ',
            'Имате 3 т. Щъркел. Край',
            'Имате 3 т. Щъркел. Край',
        ]);
        expect(last.status).toBe('done');
        expect(conversations).toEqual(['c1']);
    });

    it('reads the same wherever the connection cuts it, inside a Cyrillic letter too', async () => {
        const bytes = bytesOf(WHOLE);
        const expected = (await readEvents(...WHOLE)).all;
        for (let cut = 1; cut < bytes.length; cut++) {
            answersWith(bytes.slice(0, cut), bytes.slice(cut));
            expect((await heard()).all).toEqual(expected);
        }
        // And one byte at a time.
        answersWith(...Array.from(bytes, (byte) => Uint8Array.of(byte)));
        expect((await heard()).all).toEqual(expected);
    });

    it('waits for the whole answer when a piece is lost, rather than show a hole', async () => {
        const { all } = await readEvents(delta(0, 'Едно. '), delta(2, 'Три. '), delta(3, 'Четири. '), { type: 'answer', text: 'Едно. Две. Три. Четири.' }, DONE);
        expect(all.map((a) => a.text)).toEqual(['Едно. ', 'Едно. Две. Три. Четири.', 'Едно. Две. Три. Четири.']);
    });

    it('throws away what the server took back, and goes on from there, after a lost piece too', async () => {
        const restart = await readEvents(delta(0, 'Проверявам. '), delta(1, 'Имате 3 т. ', true), delta(2, 'Стигат. '), { type: 'answer', text: 'x' }, DONE);
        expect(restart.all.slice(0, 3).map((a) => a.text)).toEqual(['Проверявам. ', 'Имате 3 т. ', 'Имате 3 т. Стигат. ']);

        const afterLoss = await readEvents(delta(0, 'А. '), delta(2, 'В. '), delta(3, 'Ново. ', true), delta(4, 'Още. '), { type: 'answer', text: 'x' }, DONE);
        expect(afterLoss.all.slice(0, 3).map((a) => a.text)).toEqual(['А. ', 'Ново. ', 'Ново. Още. ']);
    });

    it('clears what was shown when the answer is refused', async () => {
        const refusal = { type: 'refusal', code: 'ASSISTANT_EGRESS_BLOCKED', message: 'Спрях.' } as const;
        const { all, last } = await readEvents(delta(0, 'Ключът е '), refusal, delta(1, 'тук'), DONE);
        expect(all.map((a) => a.text)).toEqual(['Ключът е ', '', '']);
        expect(last).toMatchObject({ status: 'done', notice: refusal, problem: null });
    });

    it('reads on after a halt, for the two facts that come last', async () => {
        const halt = { type: 'halt', code: 'ASSISTANT_TIME_BUDGET', message: 'Непълен.' } as const;
        const { all, last } = await readEvents(
            { type: 'answer', text: 'Имате 3 т.' },
            halt,
            { type: 'done', truncatedAny: true, partialAny: true },
        );
        expect(all.map((a) => a.status)).toEqual(['running', 'running', 'done']);
        expect(last).toMatchObject({ text: 'Имате 3 т.', notice: halt, truncatedAny: true, partialAny: true });
    });

    it('a halt before the whole answer keeps the pieces, and its code says what ran out', async () => {
        const halt = { type: 'halt', code: 'ASSISTANT_SPEND_CEILING', message: 'Лимитът е стигнат.' } as const;
        const { last } = await readEvents(delta(0, 'Имате 3 т. '), halt, DONE);
        expect(last).toMatchObject({ status: 'done', text: 'Имате 3 т. ', notice: { code: 'ASSISTANT_SPEND_CEILING' } });
    });

    it('keeps the adverts apart from the answer, and drops one whose safety wording did not come', async () => {
        const advert = { id: 'p1', company: 'Х', product: 'Y', details: null, validTo: null, safetyWording: 'Използвайте внимателно.' };
        const { safetyWording: _missing, ...bare } = { ...advert, id: 'p2' };
        const plain = { ...advert, id: 'p3', safetyWording: null };
        const { last } = await readEvents(
            { type: 'answer', text: 'Да.', promotions: [advert, bare as typeof advert, plain] },
            DONE,
        );
        expect(last.text).toBe('Да.');
        expect(last.promotions).toEqual([advert, plain]);
    });

    it('hands over the pages and the document, and takes them back when the answer is refused', async () => {
        const open = { key: 'diary.open', label: 'Дневник', params: {}, web: '/journal', mode: 'now' } as const;
        const offered = {
            links: [{ route: '/journal', label: 'Дневник' }],
            document: { kind: 'farm-campaign', label: 'Дневник', campaign: '2026-2027' },
            open,
            choices: [{ ...open, mode: 'tap' }],
        } as const;
        const { last } = await readEvents({ type: 'answer', text: 'Да.', ...offered }, DONE);
        expect(last).toMatchObject(offered);

        const refused = await readEvents(
            { type: 'answer', text: 'Да.', ...offered },
            { type: 'refusal', code: 'ASSISTANT_EGRESS_BLOCKED', message: 'Спрях.' },
            DONE,
        );
        expect(refused.last).toMatchObject({ text: '', links: [], document: null, open: null, choices: [] });
    });

    it('is not upset by what it does not show or does not know', async () => {
        const answer = {
            type: 'answer',
            text: 'Да.',
            proposal: { kind: 'cost', draft: {} },
        } as unknown as AssistantStreamEvent;
        answersWith(
            encoder.encode('data: {"type":"newer"}\n\ndata: {broken\n\ndata: null\n\nevent: x\n\n'),
            bytesOf([answer, DONE]),
        );
        const { all, last } = await heard();
        expect(all).toHaveLength(2);
        expect(last).toMatchObject({ status: 'done', text: 'Да.' });
    });
});

describe('when there is no answer', () => {
    it.each([
        ['nothing came', []],
        ['the pieces stopped', [delta(0, 'Имате ')]],
        ['the answer came and the two facts after it did not', [{ type: 'answer', text: 'Имате 3 т.' }]],
        [
            'the answer and a halt came and the two facts did not',
            [{ type: 'answer', text: 'Имате 3 т.' }, { type: 'halt', code: 'ASSISTANT_TIME_BUDGET', message: 'Непълен.' }],
        ],
        ['the server finished without an answer', [delta(0, 'Имате '), DONE]],
    ] as [string, AssistantStreamEvent[]][])('says the connection broke when %s, and keeps the text', async (_name, events) => {
        const { all, last } = await readEvents(...events);
        expect(last).toMatchObject({ status: 'failed', problem: { kind: 'interrupted' } });
        expect(last.text).toBe(all.at(-1)!.text);
        if (events.length > 0) expect(last.text).toContain('Имате');
    });

    it('does not say it after a refusal, which says it all', async () => {
        const { last } = await readEvents({ type: 'refusal', code: 'ASSISTANT_OUT_OF_SCOPE', message: 'Извън.' });
        expect(last).toMatchObject({ status: 'done', problem: null, notice: { message: 'Извън.' } });
    });

    it('a connection that dies mid-answer is a broken one, not an offline one', async () => {
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (pulls++ === 0) controller.enqueue(bytesOf([delta(0, 'Имате ')]));
                else controller.error(new TypeError('network error'));
            },
        });
        fetchMock.mockResolvedValueOnce(new Response(body));
        const { last } = await heard();
        expect(last).toMatchObject({ status: 'failed', text: 'Имате ', problem: { kind: 'interrupted' } });
    });

    it('is offline when the question never left', async () => {
        fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        expect((await heard()).last.problem).toEqual({ kind: 'offline' });
    });

    const refused = (status: number, body: unknown, headers?: Record<string, string>) => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status, headers }));
        return heard().then(({ last }) => last.problem);
    };

    it('tells the refusals apart', async () => {
        // The middleware's own 401 carries no code.
        expect(await refused(401, { error: 'Unauthorized' })).toEqual({ kind: 'signed-out' });
        expect(await refused(404, { error: { code: 'NOT_FOUND', message: 'Not found' } })).toEqual({ kind: 'switched-off' });
        expect(await refused(429, { error: { code: 'RATE_LIMITED' } }, { 'Retry-After': '17' })).toEqual({
            kind: 'too-many',
            seconds: 17,
        });
        expect(await refused(403, { error: { code: 'ACCOUNT_SUSPENDED', message: 'Спрян профил.' } })).toEqual({
            kind: 'refused',
            code: 'ACCOUNT_SUSPENDED',
        });
        expect(await refused(502, '<html>')).toEqual({ kind: 'refused', code: 'UNKNOWN' });
    });

    it('asks for consent again after the server refused for lack of it', async () => {
        rememberAiConsentThisPage();
        expect(await refused(403, { error: { code: 'AI_CONSENT_REQUIRED', message: 'x' } })).toEqual({ kind: 'consent' });
        expect(hasAgreedToAiThisPage()).toBe(false);
    });
});

/** A connection the test holds: it sends when told, and ends when aborted. */
function heldConnection() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    fetchMock.mockImplementationOnce(async (_url, init) => {
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
        init.signal!.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
        return new Response(body);
    });
    return { send: (...events: AssistantStreamEvent[]) => controller.enqueue(bytesOf(events)) };
}

describe('stopping, and silence', () => {
    it('says nothing more once stopped, and hangs up', async () => {
        const onAnswer = jest.fn();
        const connection = heldConnection();
        const stop = askAssistant({ tenantSlug: 'acme', question: 'x' }, { onConversation: jest.fn(), onAnswer });
        await new Promise((r) => setTimeout(r, 0));
        connection.send(delta(0, 'Имате '));
        await new Promise((r) => setTimeout(r, 0));
        expect(onAnswer).toHaveBeenCalledTimes(1);
        stop();
        await new Promise((r) => setTimeout(r, 0));
        expect(onAnswer).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![1].signal!.aborted).toBe(true);
    });

    it('gives up on a connection that went silent, and a heartbeat is not silence', async () => {
        jest.useFakeTimers();
        const onAnswer = jest.fn();
        const connection = heldConnection();
        askAssistant({ tenantSlug: 'acme', question: 'x' }, { onConversation: jest.fn(), onAnswer });
        await jest.advanceTimersByTimeAsync(SILENCE_MS - 1);
        connection.send(); // `: connected` alone
        await jest.advanceTimersByTimeAsync(SILENCE_MS - 1);
        expect(onAnswer).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(2);
        expect(onAnswer.mock.calls.at(-1)![0]).toMatchObject({ status: 'failed', problem: { kind: 'interrupted' } });
    });
});
