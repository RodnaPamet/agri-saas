/**
 * Provider token-usage population — unit tests.
 *
 * Verifies both providers surface `usage` on AiCompletion: actual when the
 * SDK reports it, and an `estimated` char/4 fallback when it does not.
 */
jest.mock('@/lib/observability/logger', () => ({
    logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

// ── Mock the Anthropic SDK ──
const anthropicCreate = jest.fn();
const anthropicStream = jest.fn();
jest.mock('@anthropic-ai/sdk', () => {
    return {
        __esModule: true,
        default: class Anthropic {
            messages = { create: anthropicCreate, stream: (...a: unknown[]) => anthropicStream(...a) };
            models = { list: jest.fn() };
        },
    };
});

// ── Mock the OpenAI SDK ──
const openaiCreate = jest.fn();
jest.mock('openai', () => {
    return {
        __esModule: true,
        default: class OpenAI {
            chat = { completions: { create: openaiCreate } };
            embeddings = { create: jest.fn() };
            models = { list: jest.fn() };
        },
    };
});

import { z } from 'zod';

import { ClaudeProvider } from '@/app-layer/ai/provider/claude-provider';
import { spentUsage } from '@/app-layer/ai/provider/spent-usage';
import { OpenAiCompatibleProvider } from '@/app-layer/ai/provider/openai-compatible-provider';

beforeEach(() => {
    anthropicCreate.mockReset();
    anthropicStream.mockReset();
    openaiCreate.mockReset();
});

describe('ClaudeProvider usage', () => {
    it('maps Anthropic input_tokens / output_tokens to AiUsage', async () => {
        anthropicCreate.mockResolvedValue({
            content: [{ type: 'text', text: 'hello' }],
            usage: { input_tokens: 42, output_tokens: 13 },
            stop_reason: 'end_turn',
        });
        const provider = new ClaudeProvider({ apiKey: 'k', model: 'claude-opus-4-8' });
        const out = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
        expect(out.usage).toEqual({ promptTokens: 42, completionTokens: 13, totalTokens: 55 });
        expect(out.usage!.estimated).toBeUndefined();
    });

    it('maps an assistant turn\'s toolCalls to tool_use BLOCKS — the outage', async () => {
        // The delivery half of the fix. The loop pushing an assistant turn and
        // the provider turning it into `tool_use` blocks fail SEPARATELY, so
        // both are asserted: this is what Anthropic actually receives.
        //
        // Without it the request carried a `tool_result` whose `tool_use` was
        // absent from the previous message, and the API refused every question
        // with a 400 — for every model, since nothing model-specific was
        // involved.
        anthropicCreate.mockResolvedValue({
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
        });
        const provider = new ClaudeProvider({ apiKey: 'k', model: 'claude-opus-4-8' });
        await provider.complete({
            messages: [
                { role: 'user', content: 'Каква е цената на житото' },
                {
                    role: 'assistant',
                    content: 'Проверявам.',
                    toolCalls: [{ id: 'toolu_1', name: 'price_trends', arguments: '{"commodity":"wheat"}' }],
                },
                { role: 'tool', content: '{"rows":[]}', toolCallId: 'toolu_1' },
            ],
        });
        const sent = anthropicCreate.mock.calls[0][0] as {
            messages: Array<{ role: string; content: unknown }>;
        };
        const assistant = sent.messages.find((m) => m.role === 'assistant')!;
        expect(Array.isArray(assistant.content)).toBe(true);
        const blocks = assistant.content as Array<Record<string, unknown>>;
        // Text first, then the tool_use — and `input` is an OBJECT, parsed
        // from the model's raw JSON string.
        expect(blocks.map((b) => b.type)).toEqual(['text', 'tool_use']);
        expect(blocks[1]).toMatchObject({
            type: 'tool_use',
            id: 'toolu_1',
            name: 'price_trends',
            input: { commodity: 'wheat' },
        });
        // And the tool_result that follows names that same id — the
        // correspondence the API checks.
        const toolMsg = sent.messages[sent.messages.length - 1];
        expect((toolMsg.content as Array<Record<string, unknown>>)[0]).toMatchObject({
            type: 'tool_result',
            tool_use_id: 'toolu_1',
        });
    });

    it('a malformed arguments string becomes an empty input, not a throw', async () => {
        // The model emits `arguments` as a raw string and can emit it broken.
        // The history has to stay well-formed either way: the tool already
        // refused that call on the way out, so losing the arguments from the
        // transcript beats losing the turn.
        anthropicCreate.mockResolvedValue({
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: 'end_turn',
        });
        const provider = new ClaudeProvider({ apiKey: 'k', model: 'claude-opus-4-8' });
        for (const bad of ['{not json', '', 'null', '"a string"', '42']) {
            anthropicCreate.mockClear();
            await expect(
                provider.complete({
                    messages: [
                        { role: 'assistant', content: '', toolCalls: [{ id: 't', name: 'x', arguments: bad }] },
                    ],
                }),
            ).resolves.toBeDefined();
            const sent = anthropicCreate.mock.calls[0][0] as {
                messages: Array<{ content: Array<Record<string, unknown>> }>;
            };
            expect({ bad, input: sent.messages[0].content[0].input }).toEqual({ bad, input: {} });
        }
    });

    it('estimates usage (char/4, estimated:true) when the SDK omits it', async () => {
        anthropicCreate.mockResolvedValue({
            content: [{ type: 'text', text: 'abcdefgh' }], // 8 chars → 2 tokens
            usage: undefined,
            stop_reason: 'end_turn',
        });
        const provider = new ClaudeProvider({ apiKey: 'k', model: 'claude-opus-4-8' });
        const out = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
        expect(out.usage!.estimated).toBe(true);
        expect(out.usage!.completionTokens).toBe(2);
        expect(out.usage!.totalTokens).toBeGreaterThan(0);
    });
});

describe('OpenAiCompatibleProvider usage', () => {
    it('maps prompt_tokens / completion_tokens to AiUsage', async () => {
        openaiCreate.mockResolvedValue({
            choices: [{ message: { content: 'hello', tool_calls: [] } }],
            usage: { prompt_tokens: 30, completion_tokens: 20 },
        });
        const provider = new OpenAiCompatibleProvider({
            backend: 'groq',
            baseURL: 'https://api.groq.com/openai/v1',
            apiKey: 'k',
            model: 'llama-3.3-70b-versatile',
        });
        const out = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
        expect(out.usage).toEqual({ promptTokens: 30, completionTokens: 20, totalTokens: 50 });
    });

    /**
     * #2669 — the two providers report prompt caching under OPPOSITE
     * conventions, and the cost model multiplies one field by one rate.
     */
    describe('prompt cache accounting (#2669)', () => {
        const claude = () => new ClaudeProvider({ apiKey: 'k', model: 'claude-opus-4-8' });
        const openai = () =>
            new OpenAiCompatibleProvider({
                backend: 'groq',
                baseURL: 'https://api.groq.com/openai/v1',
                apiKey: 'k',
                model: 'llama-3.3-70b-versatile',
            });

        it('THE EQUIVALENCE: one real situation, two conventions, one answer', async () => {
            // 1000 prompt tokens of which 800 were served from cache.
            //
            // Anthropic EXCLUDES the cached part from `input_tokens`, so it
            // sends 200. OpenAI INCLUDES it in `prompt_tokens`, so it sends
            // 1000 with an 800 subset. Both must arrive as the same AiUsage,
            // because `cost.ts` multiplies `promptTokens` by the full input
            // rate and `assertAiBudget` sums it against a plan limit — a field
            // that means "full-rate tokens" on one backend and "all prompt
            // tokens" on the other is wrong for one of them and errors on
            // neither.
            anthropicCreate.mockResolvedValue({
                content: [{ type: 'text', text: 'x' }],
                usage: {
                    input_tokens: 200,
                    output_tokens: 10,
                    cache_read_input_tokens: 800,
                    cache_creation_input_tokens: 0,
                },
                stop_reason: 'end_turn',
            });
            openaiCreate.mockResolvedValue({
                choices: [{ message: { content: 'x', tool_calls: [] } }],
                usage: {
                    prompt_tokens: 1000,
                    completion_tokens: 10,
                    prompt_tokens_details: { cached_tokens: 800 },
                },
            });

            const a = await claude().complete({ messages: [{ role: 'user', content: 'hi' }] });
            const o = await openai().complete({ messages: [{ role: 'user', content: 'hi' }] });

            expect(a.usage!.promptTokens).toBe(200);
            expect(o.usage!.promptTokens).toBe(200);
            expect(a.usage!.cacheReadTokens).toBe(800);
            expect(o.usage!.cacheReadTokens).toBe(800);
            // And the full-rate total agrees, which is what gets priced.
            expect(a.usage!.totalTokens).toBe(o.usage!.totalTokens);
        });

        it('null means ASKED AND NO CACHE (0); absent means NOT REPORTED (undefined)', async () => {
            // The discriminator the whole issue is about: a hit rate averaged
            // over calls that never reported is a fiction, so the two cannot
            // collapse to the same value.
            anthropicCreate.mockResolvedValue({
                content: [{ type: 'text', text: 'x' }],
                usage: {
                    input_tokens: 50,
                    output_tokens: 5,
                    cache_read_input_tokens: null,
                    cache_creation_input_tokens: null,
                },
                stop_reason: 'end_turn',
            });
            const told = await claude().complete({ messages: [{ role: 'user', content: 'hi' }] });
            expect(told.usage!.cacheReadTokens).toBe(0);

            anthropicCreate.mockResolvedValue({
                content: [{ type: 'text', text: 'x' }],
                usage: { input_tokens: 50, output_tokens: 5 },
                stop_reason: 'end_turn',
            });
            const silent = await claude().complete({ messages: [{ role: 'user', content: 'hi' }] });
            expect(silent.usage!.cacheReadTokens).toBeUndefined();
        });

        it('a cache WRITE is reported, and only Anthropic has the concept', async () => {
            anthropicCreate.mockResolvedValue({
                content: [{ type: 'text', text: 'x' }],
                usage: {
                    input_tokens: 10,
                    output_tokens: 5,
                    cache_read_input_tokens: 0,
                    cache_creation_input_tokens: 1200,
                },
                stop_reason: 'end_turn',
            });
            const a = await claude().complete({ messages: [{ role: 'user', content: 'hi' }] });
            expect(a.usage!.cacheWriteTokens).toBe(1200);

            // These hosts do not charge for a write, so the field stays
            // undefined — "no such concept" is not "we measured zero".
            openaiCreate.mockResolvedValue({
                choices: [{ message: { content: 'x', tool_calls: [] } }],
                usage: {
                    prompt_tokens: 100,
                    completion_tokens: 5,
                    prompt_tokens_details: { cached_tokens: 40 },
                },
            });
            const o = await openai().complete({ messages: [{ role: 'user', content: 'hi' }] });
            expect(o.usage!.cacheWriteTokens).toBeUndefined();
            expect(o.usage!.cacheReadTokens).toBe(40);
        });

        it('a host reporting a cached count ABOVE its own prompt total cannot go negative', async () => {
            // Defensive rather than observed: `Math.max(0, …)` is the kind of
            // clamp that is invisible until a host is inconsistent, and a
            // negative promptTokens would flow into a cost multiplication.
            openaiCreate.mockResolvedValue({
                choices: [{ message: { content: 'x', tool_calls: [] } }],
                usage: {
                    prompt_tokens: 10,
                    completion_tokens: 5,
                    prompt_tokens_details: { cached_tokens: 999 },
                },
            });
            const o = await openai().complete({ messages: [{ role: 'user', content: 'hi' }] });
            expect(o.usage!.promptTokens).toBe(0);
            expect(o.usage!.totalTokens).toBe(5);
        });
    });

    it('estimates usage when the host omits the usage object', async () => {
        openaiCreate.mockResolvedValue({
            choices: [{ message: { content: 'abcd', tool_calls: [] } }], // 4 chars → 1 token
            usage: undefined,
        });
        const provider = new OpenAiCompatibleProvider({
            backend: 'groq',
            baseURL: 'https://api.groq.com/openai/v1',
            apiKey: 'k',
            model: 'llama-3.3-70b-versatile',
        });
        const out = await provider.complete({ messages: [{ role: 'user', content: 'hi' }] });
        expect(out.usage!.estimated).toBe(true);
        expect(out.usage!.completionTokens).toBe(1);
    });
});

describe('ClaudeProvider counts what a call cost, however it ended', () => {
    const provider = () => new ClaudeProvider({ apiKey: 'k', model: 'claude-sonnet-4-6' });
    const ask = { messages: [{ role: 'user' as const, content: 'Кога да сея?' }] };
    const start = {
        type: 'message_start',
        message: {
            usage: {
                input_tokens: 300,
                output_tokens: 1,
                cache_read_input_tokens: 9000,
                cache_creation_input_tokens: 12,
            },
        },
    };
    const delta = (text: string) => ({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
    });
    const failure = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

    it('a stream reports the cached part of its prompt, as a plain call does', async () => {
        anthropicStream.mockReturnValue(
            (async function* () {
                yield start;
                yield delta('Скоро.');
                yield { type: 'message_delta', usage: { output_tokens: 7 } };
            })(),
        );
        const out = await provider().complete({ ...ask, stream: true });
        expect(out.usage).toEqual({
            promptTokens: 300,
            completionTokens: 7,
            totalTokens: 307,
            cacheReadTokens: 9000,
            cacheWriteTokens: 12,
        });
    });

    it('a stream the reader closed keeps its error and carries what was spent', async () => {
        const abort = new AbortController();
        const closed = new Error('Request was aborted.');
        anthropicStream.mockReturnValue(
            (async function* () {
                yield start;
                yield delta('а'.repeat(400));
                abort.abort();
                throw closed;
            })(),
        );
        const err = await failure(provider().complete({ ...ask, stream: true, signal: abort.signal }));
        expect(err).toBe(closed);
        expect(spentUsage(err)).toMatchObject({ promptTokens: 300, cacheReadTokens: 9000 });
        // 400 characters arrived; the running count still said 1.
        expect(spentUsage(err)!.completionTokens).toBeGreaterThanOrEqual(100);
    });

    it('a call that never reached the model costs nothing', async () => {
        const refused = new Error('connect ECONNREFUSED');
        // eslint-disable-next-line require-yield
        anthropicStream.mockReturnValue((async function* () { throw refused; })());
        anthropicCreate.mockRejectedValue(refused);
        expect(spentUsage(await failure(provider().complete({ ...ask, stream: true })))).toBeUndefined();
        const plain = new Error('connect ECONNREFUSED');
        anthropicCreate.mockRejectedValue(plain);
        expect(spentUsage(await failure(provider().complete(ask)))).toBeUndefined();
    });

    it('a plain call we timed out carries an estimate of its prompt', async () => {
        const abort = new AbortController();
        anthropicCreate.mockImplementation(async () => {
            abort.abort();
            throw new Error('Request was aborted.');
        });
        const err = await failure(provider().complete({ ...ask, signal: abort.signal }));
        expect(spentUsage(err)).toMatchObject({ estimated: true, completionTokens: 0 });
        expect(spentUsage(err)!.promptTokens).toBeGreaterThan(0);
    });

    describe('a structured call that needed a repair', () => {
        const schema = z.object({ days: z.number() });
        const answer = (input: unknown, tokens: number) => ({
            content: [{ type: 'tool_use', id: 't', name: 'respond', input }],
            usage: { input_tokens: tokens, output_tokens: 10 },
            stop_reason: 'tool_use',
        });

        it('reports both calls', async () => {
            anthropicCreate
                .mockResolvedValueOnce(answer({ days: 'много' }, 100))
                .mockResolvedValueOnce(answer({ days: 3 }, 150));
            const out = await provider().complete({ ...ask, schema });
            expect(out.parsed).toEqual({ days: 3 });
            expect(out.usage).toMatchObject({ promptTokens: 250, completionTokens: 20, totalTokens: 270 });
        });

        it('reports both when neither was usable', async () => {
            anthropicCreate.mockResolvedValue(answer({ days: 'много' }, 100));
            const err = await failure(provider().complete({ ...ask, schema }));
            expect(spentUsage(err)).toMatchObject({ promptTokens: 200, completionTokens: 20 });
        });

        it('reports the first when the second failed outright', async () => {
            anthropicCreate
                .mockResolvedValueOnce(answer({ days: 'много' }, 100))
                .mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
            const err = await failure(provider().complete({ ...ask, schema }));
            expect(spentUsage(err)).toMatchObject({ promptTokens: 100, completionTokens: 10 });
        });
    });
});
