/**
 * A hard stop on what a run of the evals may cost (#3227: the owner allowed two
 * euro in all).
 *
 * It stands in front of `fetch`, where every paid request passes: each round of
 * the tool loop, a retry, the other model the routing falls back to, and the
 * retries inside the SDK. A request goes out only when the DEAREST it can turn
 * out still fits, so the sum never passes the limit; afterwards the real figure
 * from the reply takes its place.
 */
import { estimateCostMicros, hasModelPrice } from '@/app-layer/ai/cost';

/** The most one run of the scope questions may cost, in US dollars. */
export const SCOPE_STOP_USD = 2;

const MICROS = 1_000_000;
/** On the dear side: the English of the tools and Bulgarian both take well over two bytes to a token. */
const BYTES_PER_TOKEN = 2;

interface PaidRequest { readonly model: string; readonly max_tokens: number }
interface PaidReply {
    readonly model?: string;
    readonly usage?: {
        readonly input_tokens?: number;
        readonly output_tokens?: number;
        readonly cache_read_input_tokens?: number | null;
        readonly cache_creation_input_tokens?: number | null;
    };
}

function readRequest(body: unknown): PaidRequest | null {
    try {
        const { model, max_tokens } = JSON.parse(String(body)) as Partial<PaidRequest>;
        return typeof model === 'string' && typeof max_tokens === 'number' && hasModelPrice(model) ? { model, max_tokens } : null;
    } catch {
        return null;
    }
}

export class SpendingStop {
    private micros = 0;
    private closed: string | null = null;
    /** The models that answered: a fallback is not the model production uses. */
    readonly answeredBy = new Set<string>();
    requests = 0;

    constructor(private readonly limitUsd: number, private readonly send: typeof fetch) {}

    /** Why nothing more is asked, or null. */
    get reached(): string | null {
        return this.closed;
    }

    /** What was spent, with a request that never reported back counted at its dearest. */
    get spentUsd(): number {
        return this.micros / MICROS;
    }

    readonly fetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!new URL(url).pathname.endsWith('/v1/messages')) return this.send(input, init);
        if (this.closed !== null) throw new Error(this.closed);
        const request = readRequest(init?.body);
        if (request === null) throw new Error(this.closed = 'Stopped: a request whose price is not known.');
        const dearest = estimateCostMicros(request.model, {
            promptTokens: 0,
            cacheWriteTokens: Math.ceil(Buffer.byteLength(String(init?.body)) / BYTES_PER_TOKEN),
            completionTokens: request.max_tokens,
            totalTokens: request.max_tokens,
        });
        if (this.micros + dearest > this.limitUsd * MICROS) {
            throw new Error(this.closed = `Stopped at USD ${this.spentUsd.toFixed(2)}: the next request could pass the limit of USD ${this.limitUsd}.`);
        }
        this.micros += dearest;
        this.requests += 1;
        const reply = await this.send(input, init);
        // Refused by the provider, so not charged.
        if (!reply.ok) this.micros -= dearest;
        else this.settle(request.model, dearest, await reply.clone().json().catch(() => null) as PaidReply | null);
        return reply;
    };

    private settle(asked: string, dearest: number, reply: PaidReply | null): void {
        const usage = reply?.usage;
        if (typeof usage?.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') return;
        this.answeredBy.add(reply?.model ?? asked);
        this.micros += estimateCostMicros(asked, {
            promptTokens: usage.input_tokens,
            completionTokens: usage.output_tokens,
            totalTokens: usage.input_tokens + usage.output_tokens,
            cacheReadTokens: usage.cache_read_input_tokens ?? 0,
            cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
        }) - dearest;
    }
}
