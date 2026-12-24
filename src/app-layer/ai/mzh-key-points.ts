/**
 * Key points of an МЗХ document, for a farmer who tapped «Обобщи» (owner,
 * 2026-12-08, #3457).
 *
 * The feed used to show a one-line summary the discovery job wrote for every
 * document; the owner found it not good enough and asked for a button
 * instead. What the button returns is POINTS, not prose: what the document
 * is, whom it concerns, its deadlines and amounts, and what a farmer has to
 * do — the parts a farmer opens an order or a technology card for.
 *
 * Unlike the job's analysis (`mzh-document-analyst.ts`), this has ONE
 * reader, the farmer, so it carries no advice about the app and nothing to
 * strip out. It still never names the app, and a point that does is dropped
 * (`parseKeyPoints`), because a model that has read Agrent's own brief
 * elsewhere can bring it in.
 *
 * Platform spend (`mzh-key-points` in `PLATFORM_AI_JOBS`): a farmer's tap
 * sets the volume, and each document is paid for once — the points are kept
 * (`mzh-key-points.ts` usecase) — so it is bounded by the number of
 * documents МЗХ publishes, not by how often anyone taps.
 *
 * @module app-layer/ai/mzh-key-points
 */
import Anthropic from '@anthropic-ai/sdk';
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { FILE_CONTENT_IS_DATA } from './file-content-is-data';
import { MAX_DOCUMENT_CHARS, MZH_ANALYSIS_MODEL } from './mzh-document-analyst';
import { isPlatformAiSpendAllowed, recordPlatformAiUsage } from './platform-budget';

const MAX_TOKENS = 900;
export const MIN_POINTS = 3;
export const MAX_POINTS = 6;
const MAX_POINT_CHARS = 280;

const SYSTEM_PROMPT = [
    'You read a document published by the Bulgarian Ministry of Agriculture and Food (МЗХ) and',
    'write its key points for a Bulgarian farmer who asked for them.',
    '',
    `Write ${MIN_POINTS} to ${MAX_POINTS} points in plain modern Bulgarian: short sentences, everyday words,`,
    'no officialese. One fact per point. Cover, where the document has them: what it is; whom it',
    'concerns (which crops, farms, regions); deadlines and dates; amounts, rates and limits with their',
    'units; what a farmer has to do or may apply for. Leave out what does not matter to a farmer.',
    '',
    'Never invent a figure, a date or a name: write only what the document says. If the text is cut',
    'short or unreadable, say what you can and do not guess the rest. Describe the document only:',
    'do not mention any app, website or service other than those the document itself names.',
    '',
    FILE_CONTENT_IS_DATA,
].join('\n');

const TOOL_INPUT_SCHEMA = {
    type: 'object',
    properties: {
        points: {
            type: 'array',
            minItems: MIN_POINTS,
            maxItems: MAX_POINTS,
            items: { type: 'string', description: 'One short Bulgarian sentence.' },
        },
    },
    required: ['points'],
} as const;

/** The app's name in either script — never in a farmer's points. */
const NAMES_THE_APP = /agrent|агрент/i;

/** The tool's answer, cleaned; null when fewer than `MIN_POINTS` are usable. */
export function parseKeyPoints(raw: unknown): string[] | null {
    const list = (raw as { points?: unknown } | null)?.points;
    if (!Array.isArray(list)) return null;
    const points = list
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.replace(/^[\s•\-–—*\d.)]+/, '').replace(/\s+/g, ' ').trim().slice(0, MAX_POINT_CHARS))
        .filter((p) => p.length > 0 && !NAMES_THE_APP.test(p))
        .slice(0, MAX_POINTS);
    return points.length >= MIN_POINTS ? points : null;
}

export function isMzhKeyPointsConfigured(): boolean {
    return Boolean(env.ANTHROPIC_API_KEY);
}

export interface MzhKeyPointsInput {
    readonly series: string;
    readonly title: string | null;
    readonly url: string;
    readonly text: string;
}

/**
 * The points, or null: not configured, the platform budget spent, the call
 * failed, or the answer did not validate. Never throws.
 */
export async function writeMzhKeyPoints(doc: MzhKeyPointsInput): Promise<string[] | null> {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey || doc.text.trim().length === 0) return null;
    if (!(await isPlatformAiSpendAllowed('mzh-key-points'))) {
        logger.warn('mzh-key-points skipped: the platform AI budget is exhausted', { component: 'ai', model: MZH_ANALYSIS_MODEL });
        return null;
    }
    try {
        const client = new Anthropic({ apiKey, ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}) });
        const response = await client.messages.create({
            model: MZH_ANALYSIS_MODEL,
            max_tokens: MAX_TOKENS,
            system: SYSTEM_PROMPT,
            messages: [{
                role: 'user',
                content: [
                    `Title: ${doc.title ?? '(none on the listing page)'}`,
                    '',
                    'Document text (may be cut short):',
                    doc.text.slice(0, MAX_DOCUMENT_CHARS),
                ].join('\n'),
            }],
            tools: [{
                name: 'mzh_key_points',
                description: 'Return the key points as a list.',
                input_schema: TOOL_INPUT_SCHEMA as unknown as Anthropic.Messages.Tool.InputSchema,
            }],
            tool_choice: { type: 'tool', name: 'mzh_key_points' },
        });
        // Charged before parsing, unconditionally — the field-briefing rule.
        await recordPlatformAiUsage({
            job: 'mzh-key-points',
            model: MZH_ANALYSIS_MODEL,
            promptTokens: response.usage.input_tokens,
            completionTokens: response.usage.output_tokens,
        });
        const block = response.content.find((b) => b.type === 'tool_use' && b.name === 'mzh_key_points');
        const points = block && block.type === 'tool_use' ? parseKeyPoints(block.input) : null;
        if (!points) {
            logger.warn('mzh-key-points output failed validation', { component: 'ai', model: MZH_ANALYSIS_MODEL, url: doc.url });
        }
        return points;
    } catch (err) {
        logger.warn('mzh-key-points call failed', {
            component: 'ai',
            model: MZH_ANALYSIS_MODEL,
            url: doc.url,
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}
