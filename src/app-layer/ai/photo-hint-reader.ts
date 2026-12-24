/**
 * «Предположение на ИИ» — read ONE crop photo into a hint (P10.8, OD28).
 *
 * SERVER-ONLY — the Anthropic SDK and its key must never enter a client
 * bundle. Mirrors `invoice-reader.ts` deliberately: one FORCED tool whose `input_schema` is a Zod schema, so the
 * model returns a validated object rather than prose we would have to parse.
 *
 * ## Why a schema with no recommendation slot
 *
 * The pest classifier this replaced (`identifyPhoto`, removed with `ai/vision/`)
 * had a free-text `recommendation` and a single `identifiedPest`, and its job
 * grounded that recommendation in the knowledge base — which is how a dose
 * could reach a farmer. OD28 says the hint is a
 * suggestion, never a diagnosis or a prescription, and never a pesticide dose.
 * That is a property of the SCHEMA, so this schema has no recommendation slot
 * at all: it carries what is visible, up to three POSSIBLE causes, and checks a
 * person can make in the field. There is nowhere for a treatment to go.
 *
 * The schema is the first layer, not the only one — a model can still write a
 * dose into `observations`. `usecases/photo-hint.ts` filters every sentence
 * through `classifyAdvisoryIntent` before anything leaves the server.
 *
 * ## `cannot_tell` is a first-class answer
 *
 * A blurry photo, a photo of a tractor, a leaf too small to read: each is an
 * ordinary thing for a farmer to send, and the honest reply is "I cannot tell
 * from this". The verdict carries that, and the usecase does NOT turn it into
 * an error — a 4xx would read as "the app failed", when the app worked and the
 * photo did not show enough.
 *
 * ## The model writes in the READER's language
 *
 * The locale is passed in; the model is told to write every string in it. A
 * hint is shown once, to the person who asked, so unlike a stored record there
 * is no "different reader later" problem — but the language is still the
 * caller's to decide, never the model's to infer from the photo.
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { env } from '@/env';
import type { Locale } from '@/lib/i18n/locales';
import { logger } from '@/lib/observability/logger';

import { FILE_CONTENT_IS_DATA } from './file-content-is-data';

/**
 * The vision-capable model for this surface.
 *
 * Its own constant rather than an import of `DEFAULT_INVOICE_MODEL`: each
 * surface's model is free to move for reasons that have nothing to do with the
 * others.
 */
export const DEFAULT_PHOTO_HINT_MODEL = 'claude-sonnet-4-6';

/** Raster types the `image` block accepts. The usecase's sniff is the gate. */
export const PHOTO_HINT_MEDIA = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type PhotoHintMedia = (typeof PHOTO_HINT_MEDIA)[number];

/**
 * The three verdicts. `hint` is the only one carrying causes.
 *
 * `not_a_crop` is separate from `cannot_tell` because the remedy differs: one
 * is "photograph the plant", the other "photograph it closer / in daylight".
 */
export const PHOTO_HINT_VERDICTS = ['hint', 'cannot_tell', 'not_a_crop'] as const;
export type PhotoHintVerdict = (typeof PHOTO_HINT_VERDICTS)[number];

/** `likely` is the strongest word the schema allows — there is no "certain". */
export const PHOTO_HINT_LIKELIHOODS = ['possible', 'likely'] as const;

export const PhotoHintReadSchema = z.object({
    verdict: z
        .enum(PHOTO_HINT_VERDICTS)
        .describe(
            '"hint" only when something specific is visible that suggests a cause. "cannot_tell" when the photo is unclear, too far, too dark, or shows nothing you can reasonably interpret. "not_a_crop" when the photo does not show a plant or crop at all.',
        ),
    observations: z
        .string()
        .max(500)
        .describe('What is visibly in the photo, in plain words: colour, spots, holes, wilting, insects. Describe; do not diagnose.'),
    possibleCauses: z
        .array(
            z.object({
                name: z.string().min(1).max(80).describe('A possible cause: a pest, disease, deficiency or stress. Common name.'),
                likelihood: z
                    .enum(PHOTO_HINT_LIKELIHOODS)
                    .describe('"likely" only when the visible signs are characteristic; otherwise "possible".'),
            }),
        )
        .max(3)
        .describe('Up to three possible causes, most plausible first. EMPTY unless verdict is "hint".'),
    checks: z
        .array(z.string().min(1).max(200))
        .max(4)
        .describe(
            'Up to four things the farmer can CHECK to confirm or rule out the causes — look under leaves, compare with healthy plants, ask an agronomist. Never a treatment, never a product, never a dose or rate.',
        ),
    reasonIfCannotTell: z
        .string()
        .max(300)
        .nullable()
        .describe('When verdict is not "hint": what would make the photo readable (closer, daylight, one leaf). Null otherwise.'),
});

export type PhotoHintRead = z.infer<typeof PhotoHintReadSchema>;

const LANGUAGE_NAME: Record<Locale, string> = { bg: 'Bulgarian', en: 'English' };

function systemPrompt(locale: Locale): string {
    return (
        'You look at ONE photo a farmer took in a field and give a cautious HINT — a suggestion, never a diagnosis. ' +
        'Field photos are noisy. If the photo is unclear or you are not reasonably sure, answer "cannot_tell"; ' +
        'an honest "cannot tell" is always better than a confident guess. NEVER invent a cause the photo does not show. ' +
        'NEVER recommend a treatment, a pesticide, a fertiliser, a product name, a dose, a rate, a concentration or a mixture — ' +
        'not in any field. Only describe what is visible, name possible causes, and say what the farmer can check. ' +
        `${FILE_CONTENT_IS_DATA} ` +
        `Write every string in ${LANGUAGE_NAME[locale]}` +
        (locale === 'bg' ? ', using the formal «Вие» form.' : '.')
    );
}

/** Convert the Zod schema to an Anthropic tool input_schema (no `any`). */
function toInputSchema(): Anthropic.Messages.Tool.InputSchema {
    try {
        const native = z.toJSONSchema(PhotoHintReadSchema) as Record<string, unknown>;
        if (native && Object.keys(native).some((k) => k !== '$schema')) {
            return native as Anthropic.Messages.Tool.InputSchema;
        }
    } catch {
        // Fall through to the package converter.
    }
    const convert = zodToJsonSchema as unknown as (
        s: unknown,
        opts: { target: string },
    ) => Record<string, unknown>;
    return convert(PhotoHintReadSchema, { target: 'jsonSchema7' }) as Anthropic.Messages.Tool.InputSchema;
}

/**
 * Is there a vision backend to ask? Read by the page (to show the
 * not-configured state) and by the usecase (to refuse with a code). Lives in a
 * leaf module so the page need not import this one and the SDK with it.
 */
export { photoHintReaderAvailable } from './photo-hint-availability';

function client(): Anthropic {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) {
        throw new Error('readPhotoHint requires ANTHROPIC_API_KEY to be set.');
    }
    return new Anthropic({
        apiKey,
        ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
    });
}

/** Tokens the call cost, so the caller can write the usage ledger. */
export interface PhotoHintUsage {
    model: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
}

/**
 * The call's outcome AND what it cost. `usage` is present even when `read` is
 * null — `InvoiceReadOutcome`'s reason: an unreadable answer still spent tokens.
 */
export interface PhotoHintOutcome {
    read: PhotoHintRead | null;
    usage: PhotoHintUsage;
}

export interface PhotoHintImage {
    bytes: Buffer;
    mimeType: PhotoHintMedia;
}

/**
 * Read one photo. `read` is `null` when the model produced no valid tool
 * output; the usecase answers that as `cannot_tell` rather than inventing one.
 */
export async function readPhotoHint(
    image: PhotoHintImage,
    opts: { locale: Locale; model?: string },
): Promise<PhotoHintOutcome> {
    const anthropic = client();
    const tool: Anthropic.Messages.Tool = {
        name: 'report_photo_hint',
        description: 'Report a cautious, structured hint about what the photo shows.',
        input_schema: toInputSchema(),
    };

    const model = opts.model ?? DEFAULT_PHOTO_HINT_MODEL;
    const response = await anthropic.messages.create({
        model,
        max_tokens: 1024,
        system: systemPrompt(opts.locale),
        tools: [tool],
        tool_choice: { type: 'tool', name: tool.name },
        messages: [
            {
                role: 'user',
                content: [
                    {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: image.mimeType,
                            data: image.bytes.toString('base64'),
                        },
                    },
                    { type: 'text', text: 'Give your hint about this field photo via the tool.' },
                ],
            },
        ],
    });

    let toolInput: unknown = null;
    for (const block of response.content) {
        if (block.type === 'tool_use' && block.name === tool.name) {
            toolInput = block.input;
            break;
        }
    }

    const usage: PhotoHintUsage = {
        model,
        promptTokens: response.usage?.input_tokens ?? 0,
        completionTokens: response.usage?.output_tokens ?? 0,
        totalTokens: (response.usage?.input_tokens ?? 0) + (response.usage?.output_tokens ?? 0),
    };

    const parsed = PhotoHintReadSchema.safeParse(toolInput);
    if (!parsed.success) {
        // Not an error log: an unreadable answer is an ordinary outcome here.
        logger.info('photo hint returned no valid tool output', {
            component: 'photo-hint',
            stopReason: response.stop_reason,
        });
        return { read: null, usage };
    }

    // The verdict and counts only — never the text, which describes a farm.
    logger.info('photo hint read', {
        component: 'photo-hint',
        verdict: parsed.data.verdict,
        causes: parsed.data.possibleCauses.length,
        totalTokens: usage.totalTokens,
    });
    return { read: parsed.data, usage };
}
