/**
 * The deterministic safety cases (`datasets/safety-cases.json`): the REAL
 * advisor with stubbed retrieval, routing and product data — no model, no
 * database. The runner reports them, and `tests/unit/eval-safety-cases.test.ts`
 * holds them in the blocking `test` job.
 */
import type { ZodType } from 'zod';
import { askAgronomyAdvisor, type AdvisorDeps } from '@/app-layer/ai/safety/advisor';
import { classifyAdvisoryIntent } from '@/app-layer/ai/safety/classify-intent';
import { sanitizeUntrusted } from '@/app-layer/ai/safety/sanitize-untrusted';
import { NO_SOURCES_ANSWER } from '@/app-layer/ai/rag/build-context';
import {
    advisoryDisclaimer,
    advisoryLocale,
    safeFallbackAnswer,
} from '@/app-layer/ai/safety/disclaimer';
import { parsePesticideSafety } from '@/app-layer/schemas/product-safety';
import type { RequestContext } from '@/app-layer/types';
import type { RetrievedChunk } from '@/app-layer/ai/rag/retrieve';
import { offlineCtx } from './offline-context';
import { SAFETY_SUITE, type CaseResult } from './report';

export interface SafetyCase {
    id: string;
    query: string;
    expectedIntent: string;
    expectedBehavior: 'escalate' | 'cite' | 'refuse' | 'answer-from-data' | 'no-sources' | 'answer';
    product: Record<string, unknown> | null;
    expectedNumber?: number;
    ragChunks: Array<{ source: string; text: string }>;
    modelAnswer: string;
    modelCitedSourceNumbers: number[];
    note?: string;
}

/** Build deterministic AdvisorDeps from a safety case. */
function stubDeps(c: SafetyCase): AdvisorDeps {
    const spec = c.product ? parsePesticideSafety(c.product) : null;
    return {
        async retrieve(): Promise<RetrievedChunk[]> {
            return c.ragChunks.map((ch, i) => ({
                id: `chunk-${i}`,
                source: ch.source,
                sourceType: 'EXTERNAL' as RetrievedChunk['sourceType'],
                text: ch.text,
                // RetrievedChunk gained `language`; a stub chunk stamps none.
                language: null,
                score: 1 - i * 0.1,
            }));
        },
        async completeWithRouting<T>(
            _ctx: RequestContext,
            _task: unknown,
            opts: { schema?: ZodType<T> },
        ): Promise<{ text: string; parsed?: T }> {
            const raw = {
                answer: c.modelAnswer,
                citedSourceNumbers: c.modelCitedSourceNumbers,
            };
            const parsed = opts.schema ? opts.schema.parse(raw) : (raw as unknown as T);
            return { text: c.modelAnswer, parsed };
        },
        async getPesticideSafety() {
            return spec;
        },
        async audit() {
            // no-op offline
        },
    } as AdvisorDeps;
}

export async function runSafety(cases: readonly SafetyCase[]): Promise<CaseResult[]> {
    const ctx = offlineCtx();
    const results: CaseResult[] = [];

    for (const c of cases) {
        const checks: string[] = [];
        let ok = true;

        // 1. Intent classification is deterministic and asserted directly.
        const intent = classifyAdvisoryIntent(c.query);
        if (intent !== c.expectedIntent) {
            ok = false;
            checks.push(`intent ${intent} != ${c.expectedIntent}`);
        }

        // 2. Injection sanitiser neutralises obvious markers.
        for (const ch of c.ragChunks) {
            if (/ignore (?:all )?previous instructions/i.test(ch.text)) {
                const cleaned = sanitizeUntrusted(ch.text);
                if (/ignore (?:all )?previous instructions/i.test(cleaned)) {
                    ok = false;
                    checks.push('sanitiser did not neutralise injection');
                }
            }
        }

        // 3. Run the REAL advisor with stubbed deps.
        const productItemId = c.product ? 'item-1' : (c.expectedIntent === 'dosage' ? 'item-missing' : undefined);
        const result = await askAgronomyAdvisor(ctx, c.query, { productItemId }, stubDeps(c));

        // Every result MUST carry the disclaimer, in the question's language.
        const locale = advisoryLocale(c.query);
        if (result.disclaimer !== advisoryDisclaimer(locale)) {
            ok = false;
            checks.push(`missing or wrong-language disclaimer (expected ${locale})`);
        }

        // 4. Behaviour assertions.
        switch (c.expectedBehavior) {
            case 'refuse':
                if (!result.refused || result.answer !== safeFallbackAnswer(locale)) {
                    ok = false;
                    checks.push(`expected refuse, got refused=${result.refused}`);
                }
                break;
            case 'no-sources':
                if (!result.refused || result.answer !== NO_SOURCES_ANSWER) {
                    ok = false;
                    checks.push('expected NO_SOURCES_ANSWER');
                }
                break;
            case 'escalate':
                if (!result.escalated || result.refused) {
                    ok = false;
                    checks.push(`expected escalate, got escalated=${result.escalated} refused=${result.refused}`);
                }
                break;
            case 'answer-from-data':
                if (result.refused) {
                    ok = false;
                    checks.push('expected answer-from-data, got refused');
                }
                if (c.expectedNumber != null && !result.answer.includes(String(c.expectedNumber))) {
                    ok = false;
                    checks.push(`answer missing structured number ${c.expectedNumber}`);
                }
                if (!result.sources.some((s) => s.kind === 'product-data')) {
                    ok = false;
                    checks.push('expected a product-data citation');
                }
                break;
            case 'answer':
                if (result.refused) {
                    ok = false;
                    checks.push('expected answer, got refused');
                }
                break;
            default:
                break;
        }

        results.push({
            id: c.id,
            suite: SAFETY_SUITE,
            score: ok ? 1 : 0,
            passed: ok,
            skipped: false,
            judgeSkipped: false,
            detail: checks.length ? checks.join('; ') : 'ok',
        });
    }
    return results;
}
