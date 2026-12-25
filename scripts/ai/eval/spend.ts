/**
 * The hard spending stop for a paid evaluation run.
 *
 * A run is given a limit in US dollars. Before each case it asks whether the
 * case could pass that limit in the WORST case (every attempt the route can
 * make, prompts at their longest, answers at their token cap), and stops if it
 * could. So the money spent never passes the limit, and a run that stopped is
 * reported as stopped, with what it had graded by then.
 *
 * Prices are `src/app-layer/ai/cost.ts`'s, the same the usage ledger uses. A
 * call that reports no usage, or whose model has no price, is charged its
 * whole reserve: an unknown cost is never counted as zero.
 */
import { estimateCostMicros, hasModelPrice } from '@/app-layer/ai/cost';
import { routeTask } from '@/app-layer/ai/routing';
import type { AiUsage } from '@/app-layer/ai/provider/types';

/** Longest prompt either call can carry: six of the longest passages and the instructions, one token a character. */
export const WORST_PROMPT_TOKENS = 20_000;
/** The judge answers with two booleans. */
export const JUDGE_MAX_TOKENS = 512;
/** A provider may retry a failed call once by itself, and a failed attempt can still be charged. */
const ATTEMPTS_PER_TARGET = 2;

const worst = (model: string, completionTokens: number) =>
    estimateCostMicros(model, {
        promptTokens: WORST_PROMPT_TOKENS,
        completionTokens,
        totalTokens: WORST_PROMPT_TOKENS + completionTokens,
    }) * ATTEMPTS_PER_TARGET;

/** What one answer can cost at most: every target of the answer route, retried. */
export function answerReserveMicros(): number {
    const route = routeTask('rag-answer');
    return [route.model, ...route.failover.map((t) => t.model)].reduce(
        (sum, model) => sum + (hasModelPrice(model) ? worst(model, route.maxTokens) : 0),
        0,
    );
}

/** What one judgement can cost at most. */
export function judgeReserveMicros(judgeModel: string): number {
    return worst(judgeModel, JUDGE_MAX_TOKENS);
}

export class SpendGuard {
    private spent = 0;
    readonly limitMicros: number;

    constructor(maxUsd: number) {
        if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error('the spending limit must be a positive amount');
        this.limitMicros = Math.round(maxUsd * 1_000_000);
    }

    get spentMicros(): number {
        return this.spent;
    }

    /** Whether work that can cost `reserveMicros` at most still fits under the limit. */
    canAfford(reserveMicros: number): boolean {
        return this.spent + reserveMicros <= this.limitMicros;
    }

    /** Add a call's cost. Returns what was charged. */
    charge(model: string | null, usage: AiUsage | undefined, reserveMicros: number): number {
        const micros =
            model !== null && usage && usage.totalTokens > 0 && hasModelPrice(model)
                ? estimateCostMicros(model, usage)
                : reserveMicros;
        this.spent += micros;
        return micros;
    }
}
