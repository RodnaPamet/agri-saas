/**
 * The assistant's conversations (#3903), with the real stream reader under them
 * and a server that goes on sending after it was told to stop.
 */
import { sseFormat, type AssistantStreamEvent } from '@/app-layer/ai/assistant/stream-events';
import {
    askQuestion,
    draftOf,
    isAnswering,
    onAnswered,
    setDraft,
    startNewConversation,
    stopAnswer,
    turnsOf,
    type AssistantOwner,
} from '@/components/assistant/store';

const encoder = new TextEncoder();
const realFetch = global.fetch;

interface Connection {
    readonly url: string;
    readonly body: { question: string; conversationId?: string };
    send(...events: AssistantStreamEvent[]): Promise<void>;
    close(): void;
}
let connections: Connection[] = [];

beforeEach(() => {
    connections = [];
    global.fetch = (async (url: string, init: RequestInit) => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        // The signal is NOT obeyed: what is on its way arrives anyway.
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
        connections.push({
            url,
            body: JSON.parse(init.body as string) as Connection['body'],
            send: async (...events) => {
                events.forEach((event) => controller.enqueue(encoder.encode(sseFormat(event))));
                await settle();
            },
            close: () => controller.close(),
        });
        return new Response(body);
    }) as typeof fetch;
});
afterEach(async () => {
    connections.forEach((connection) => connection.close());
    await settle();
    global.fetch = realFetch;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let person = 0;
/** A person nobody else in this file is: the store outlives a test, as it does a page. */
const someone = (): AssistantOwner => ({ userId: `u${++person}`, tenantSlug: 'acme' });

const texts = (owner: AssistantOwner) => turnsOf(owner).map((t) => [t.question, t.answer.status, t.answer.text]);
const conversation = (conversationId: string): AssistantStreamEvent => ({ type: 'conversation', conversationId });
const delta = (seq: number, text: string): AssistantStreamEvent => ({ type: 'answer_delta', seq, text });
const answer = (text: string): AssistantStreamEvent => ({ type: 'answer', text });
const DONE: AssistantStreamEvent = { type: 'done', truncatedAny: false, partialAny: false };

describe('the assistant store', () => {
    it('keeps the turns, and names the conversation from the second question on', async () => {
        const me = someone();
        expect(askQuestion(me, '  Колко карбамид имам? ')).toBe(true);
        expect(texts(me)).toEqual([['Колко карбамид имам?', 'running', '']]);
        await settle();
        await connections[0]!.send(conversation('c1'), delta(0, 'Имате '), answer('Имате 3 т.'), DONE);

        askQuestion(me, 'А дизел?');
        await settle();
        await connections[1]!.send(conversation('c2'), answer('Не.'), DONE);
        expect(texts(me)).toEqual([
            ['Колко карбамид имам?', 'done', 'Имате 3 т.'],
            ['А дизел?', 'done', 'Не.'],
        ]);

        // The server may file it elsewhere: the last id it gave is the one.
        askQuestion(me, 'Още?');
        await settle();
        expect(connections.map((c) => c.body.conversationId)).toEqual([undefined, 'c1', 'c2']);
    });

    it('keeps the page a question was asked from, for asking it again', () => {
        const me = someone();
        const pageContext = { route: '/t/[tenantSlug]/journal' };
        askQuestion(me, 'Какво има тук?', pageContext);
        expect(turnsOf(me)[0]!.pageContext).toEqual(pageContext);
    });

    it('asks nothing for an empty text, or while an answer is still arriving', async () => {
        const me = someone();
        expect(askQuestion(me, ' \n ')).toBe(false);
        expect(askQuestion(me, 'Едно')).toBe(true);
        expect(askQuestion(me, 'Две')).toBe(false);
        await settle();
        expect(connections.map((c) => c.body.question)).toEqual(['Едно']);
    });

    it('stops: what arrived stays, what comes later does not, and one can ask again', async () => {
        const me = someone();
        askQuestion(me, 'Едно');
        await settle();
        await connections[0]!.send(conversation('c1'), delta(0, 'Имате '));
        stopAnswer(me);
        expect(texts(me)).toEqual([['Едно', 'stopped', 'Имате ']]);
        expect(isAnswering(turnsOf(me))).toBe(false);

        askQuestion(me, 'Две');
        await settle();
        await connections[0]!.send(delta(1, 'късно'), answer('Късно.'), DONE);
        expect(texts(me)).toEqual([['Едно', 'stopped', 'Имате '], ['Две', 'running', '']]);
        expect(connections[1]!.body.conversationId).toBe('c1');
    });

    it('stopping when nothing runs changes nothing', async () => {
        const me = someone();
        stopAnswer(me);
        expect(turnsOf(me)).toEqual([]);
        askQuestion(me, 'Едно');
        await settle();
        await connections[0]!.send(answer('Да.'), DONE);
        const before = turnsOf(me);
        stopAnswer(me);
        expect(turnsOf(me)).toBe(before);
    });

    it('a new conversation gets nothing of the old one, not even its id', async () => {
        const me = someone();
        askQuestion(me, 'Старо');
        await settle();
        await connections[0]!.send(delta(0, 'Старо '));
        startNewConversation(me);
        expect(turnsOf(me)).toEqual([]);

        askQuestion(me, 'Ново');
        await settle();
        await connections[0]!.send(conversation('old'), delta(1, 'късно'), answer('Късно.'), DONE);
        expect(texts(me)).toEqual([['Ново', 'running', '']]);
        await connections[1]!.send(answer('Нов отговор.'), DONE);
        askQuestion(me, 'Още');
        await settle();
        expect(connections[2]!.body.conversationId).toBeUndefined();
    });

    it('tells of an answer once, when it is complete, and only of its own', async () => {
        const me = someone();
        const other = { ...me, tenantSlug: 'beta' };
        const heard: string[] = [];
        const stopHearing = onAnswered(me, (a) => heard.push(a.text));

        askQuestion(me, 'Едно');
        askQuestion(other, 'Чуждо');
        await settle();
        await connections[0]!.send(delta(0, 'Да'), answer('Да.'));
        expect(heard).toEqual([]);
        await connections[0]!.send(DONE);
        await connections[1]!.send(answer('Чуждо.'), DONE);
        // What changes afterwards is not an answer.
        setDraft(me, 'Две');
        expect(heard).toEqual(['Да.']);

        // Stopped, broken off, or left for a new conversation: not an answer.
        askQuestion(me, 'Две');
        await settle();
        await connections[2]!.send(answer('Две.'));
        stopAnswer(me);
        await connections[2]!.send(DONE);
        askQuestion(me, 'Три');
        await settle();
        await connections[3]!.send(answer('Три.'));
        startNewConversation(me);
        await connections[3]!.send(DONE);
        expect(heard).toEqual(['Да.']);

        stopHearing();
        askQuestion(me, 'Четири');
        await settle();
        await connections[4]!.send(answer('Четири.'), DONE);
        expect(heard).toEqual(['Да.']);
    });

    it('keeps the question being typed, for each farm, and through a new conversation', () => {
        const me = someone();
        setDraft(me, 'Колко кар');
        expect(draftOf({ ...me, tenantSlug: 'beta' })).toBe('');
        startNewConversation(me);
        expect(draftOf(me)).toBe('Колко кар');
    });

    it('two farms, and two people, never see each other\'s', async () => {
        const me = someone();
        const otherFarm = { ...me, tenantSlug: 'beta' };
        const otherPerson = { ...someone(), tenantSlug: me.tenantSlug };
        askQuestion(me, 'Едно');
        askQuestion(otherFarm, 'Две');
        await settle();
        await connections[0]!.send(conversation('c1'), answer('За първото.'), DONE);
        expect(texts(me)).toEqual([['Едно', 'done', 'За първото.']]);
        expect(texts(otherFarm)).toEqual([['Две', 'running', '']]);
        expect(turnsOf(otherPerson)).toEqual([]);

        await connections[1]!.send(answer('За второто.'), DONE);
        askQuestion(otherFarm, 'Три');
        await settle();
        expect(connections.map((c) => [c.url, c.body.conversationId])).toEqual([
            ['/api/t/acme/assistant/stream', undefined],
            ['/api/t/beta/assistant/stream', undefined],
            ['/api/t/beta/assistant/stream', undefined],
        ]);
    });
});
