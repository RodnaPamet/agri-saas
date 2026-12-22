/**
 * «Обясни» — a block's weather warning, explained on request (#3773).
 *
 * The server has already judged the weather (`@/lib/agro/rules`). The model
 * only puts that judgement into words, so it is given the verdict, the limits
 * behind it, the block's crop and up to ten days of weather, and nothing else:
 * no block name, no place, no person (owner, 2026-12-22).
 *
 * What comes back is checked before a farmer sees it: no dose, and no Russian
 * in a Bulgarian answer. One corrected retry, then null.
 */
import { z } from 'zod';
import type { RequestContext } from '@/app-layer/types';
import type { WarningWeatherDay } from '@/app-layer/usecases/smart-defaults';
import type { Locale } from '@/lib/i18n/locales';
import { logger } from '@/lib/observability/logger';
import { findRussianLeakage } from './bulgarian-output';
import { withLocaleInstruction } from './locale-instruction';
import { completeWithRouting } from './routing';
import { isPrescriptive, withoutPrescriptions } from './safety/prescriptions';
import { sanitizeUntrusted } from './safety/sanitize-untrusted';

export const WARNING_KINDS = ['SPRAY_WINDOW', 'DISEASE_RISK'] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];

export const EXPLANATION_CONFIDENCE = ['low', 'medium', 'high'] as const;

const ExplanationSchema = z.object({
    explanation: z.string().min(1).max(1200),
    factors: z.array(z.string().min(1).max(200)).max(6),
    confidence: z.enum(EXPLANATION_CONFIDENCE),
});
export type WarningExplanationText = z.infer<typeof ExplanationSchema>;

export interface WarningToExplain {
    kind: WarningKind;
    /** The rule's own English sentences, limits included. */
    reasons: string[];
    /** The day the warning is about, YYYY-MM-DD. */
    date: string;
    /** Oldest first, ending on `date`. */
    days: WarningWeatherDay[];
    /** What is grown on the block. Empty when the farm has not said. */
    crops: string[];
}

const SYSTEM = `You explain ONE weather warning about a farm field to the farmer who works it.
The warning was already decided by fixed rules. Explain it; do not judge it again.

Rules:
- Ground every statement in the data given. NEVER invent a measurement, a date, a pest or a disease that is not supported by it.
- Do not predict weather. No forecast is given to you.
- If the crop is given, say what the warning means for that crop. If it is not given, do not guess one.
- NEVER name a product or an active substance, and NEVER state a dose rate, a mix, a pre-harvest interval or a re-entry interval.
- Plain words and short sentences. "explanation" is 2 to 4 sentences: what the warning means and what is sensible to do or check today.
- "factors" are up to 4 short facts from the data that led to the warning, each with its figure and unit.
- "confidence" is how well the data supports the explanation: "low" when values are missing.

Return only a JSON object: {"explanation": string, "factors": string[], "confidence": "low" | "medium" | "high"}.`;

const WARNING_NAME: Record<WarningKind, string> = {
    SPRAY_WINDOW: 'The day is unsuitable for spraying.',
    DISEASE_RISK: 'High risk of leaf disease, from consecutive warm and wet days.',
};

function dayLine(d: WarningWeatherDay): string {
    const v = (n: number | null, unit: string) => (n == null ? 'not measured' : `${n} ${unit}`);
    return `${d.date}: mean temperature ${v(d.tempMeanC, '°C')}, rain ${v(d.precipMm, 'mm')}, `
        + `strongest wind ${v(d.windMaxKmh, 'km/h')}, mean humidity ${v(d.humidityMean, '%')}`;
}

/** Exported for the test that pins what leaves the server. */
export function warningPrompt(input: WarningToExplain): string {
    return [
        `Warning for ${input.date}: ${WARNING_NAME[input.kind]}`,
        `Why the rules raised it: ${input.reasons.join('; ') || 'not stated'}`,
        `Crop: ${input.crops.map(sanitizeUntrusted).join(', ') || 'not given'}`,
        'Weather:',
        ...input.days.map(dayLine),
    ].join('\n');
}

/** What is wrong with an answer, in words the model can act on. null = fit to show. */
function check(raw: unknown, locale: Locale): { answer: WarningExplanationText } | { fault: string } {
    const parsed = ExplanationSchema.safeParse(raw);
    if (!parsed.success) return { fault: 'It was not the JSON object asked for.' };

    const explanation = withoutPrescriptions(parsed.data.explanation).text;
    if (!explanation) return { fault: 'It gave a dose or a mix, which is never allowed here.' };
    const answer = {
        explanation,
        factors: parsed.data.factors.filter((f) => !isPrescriptive(f)),
        confidence: parsed.data.confidence,
    };
    if (locale === 'bg' && findRussianLeakage(answer).length > 0) {
        return { fault: 'It contained Russian. Write in Bulgarian only.' };
    }
    return { answer };
}

function readJson(text: string): unknown {
    try {
        return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
        return null;
    }
}

/**
 * Ask for the explanation. null when two answers in a row were unfit to show;
 * throws what the router throws (budget, rate limit, no provider).
 */
export async function explainWarning(
    ctx: RequestContext,
    input: WarningToExplain,
    locale: Locale,
): Promise<WarningExplanationText | null> {
    const prompt = warningPrompt(input);
    let fault: string | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        const completion = await completeWithRouting(ctx, 'warning-explanation', {
            messages: [
                { role: 'system', content: withLocaleInstruction(SYSTEM, locale) },
                {
                    role: 'user',
                    // The retry must read differently, or the response cache
                    // would hand back the very answer being refused.
                    content: fault ? `${prompt}\n\nYour previous answer was refused. ${fault}` : prompt,
                },
            ],
            schema: ExplanationSchema,
            schemaName: 'warning_explanation',
        });
        const result = check(completion.parsed ?? readJson(completion.text), locale);
        if ('answer' in result) return result.answer;
        fault = result.fault;
        logger.warn('warning explanation refused', { component: 'ai', kind: input.kind, attempt, fault });
    }
    return null;
}
