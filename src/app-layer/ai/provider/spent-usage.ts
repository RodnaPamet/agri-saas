/**
 * Tokens a call cost even though it did not end in an answer.
 *
 * A provider reports usage on success. A stream the reader closed, a timeout
 * and a structured call whose repair also failed cost money too, and the
 * monthly budget is only a bound if they reach the ledger.
 *
 * The figure travels BESIDE the error in a WeakMap rather than in a wrapper:
 * routing and the stream route classify errors by their class, status and name
 * (retry, failover, which sentence the person gets), and a wrapped error would
 * change all three.
 */
import type { AiUsage } from './types';

const spentBy = new WeakMap<object, AiUsage>();

/** The usage of two calls made for one completion. */
export function addUsage(a: AiUsage, b: AiUsage): AiUsage {
    // `undefined` stays undefined only when NEITHER call reported the figure.
    const sum = (x?: number, y?: number) =>
        x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
    const cacheReadTokens = sum(a.cacheReadTokens, b.cacheReadTokens);
    const cacheWriteTokens = sum(a.cacheWriteTokens, b.cacheWriteTokens);
    return {
        promptTokens: a.promptTokens + b.promptTokens,
        completionTokens: a.completionTokens + b.completionTokens,
        totalTokens: a.totalTokens + b.totalTokens,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        ...(a.estimated || b.estimated ? { estimated: true } : {}),
    };
}

/** Note what `err`'s call cost, on top of anything already noted for it. */
export function noteSpent(err: unknown, usage: AiUsage): void {
    if (typeof err !== 'object' || err === null) return;
    const before = spentBy.get(err);
    spentBy.set(err, before ? addUsage(before, usage) : usage);
}

/** What the failed call cost, or undefined when nothing is known to be owed. */
export function spentUsage(err: unknown): AiUsage | undefined {
    return typeof err === 'object' && err !== null ? spentBy.get(err) : undefined;
}
