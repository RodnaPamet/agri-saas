/**
 * Reading a laboratory's soil report (#4012).
 *
 * SERVER-ONLY. One FORCED tool with a Zod schema, as `delivery-note-reader.ts`.
 * It copies the figures with the units printed beside them and converts nothing:
 * whether a figure can be kept is `usecases/soil-report.ts`'s to say.
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import { env } from '@/env';
import { PHOSPHORUS_UNITS, POTASSIUM_UNITS } from '@/lib/agriculture/soil-analysis';
import { logger } from '@/lib/observability/logger';

import { FILE_CONTENT_IS_DATA } from './file-content-is-data';
import type { FileKindMedia } from './file-kind-reader';

/** Small print in tables, where a misread digit costs a season's fertiliser. */
export const SOIL_REPORT_MODEL = 'claude-sonnet-4-6';

const figure = (what: string) => z.number().nullable().describe(`${what} Null when it is not reported or cannot be read.`);

const SampleSchema = z.object({
    place: z.string().max(200).nullable().describe('What the report calls this sample: a field, a parcel, a number. Null if nothing.'),
    depthFromCm: z.number().int().nullable().describe('The upper end of the depth in centimetres. Null if no depth is printed.'),
    depthToCm: z.number().int().nullable().describe('The lower end of the depth in centimetres.'),
    phWater: figure('pH measured in water (H2O).'),
    phKcl: figure('pH measured in KCl.'),
    humusPct: figure('Humus or organic matter, in per cent. NOT organic carbon: leave this null when only carbon is given.'),
    mineralNitrogen: figure('Mineral nitrogen, ammonium and nitrate TOGETHER. Null when only one of the two is reported.'),
    mineralNitrogenIsMgPerKg: z.boolean().describe('True when mineral nitrogen is printed in mg/kg, ppm or mg/1000 g.'),
    totalNitrogenPct: figure('Total nitrogen, in per cent.'),
    phosphorus: figure('Available phosphorus, as printed.'),
    phosphorusUnit: z
        .enum(PHOSPHORUS_UNITS)
        .nullable()
        .describe('The unit printed for phosphorus. P2O5_* when it is given as P2O5, P_MG_KG only when as the element P. Null if it is another or is not printed: never guess.'),
    potassium: figure('Available potassium, as printed.'),
    potassiumUnit: z
        .enum(POTASSIUM_UNITS)
        .nullable()
        .describe('The unit printed for potassium. K2O_* when it is given as K2O, K_MG_KG only when as the element K. Null if it is another or is not printed: never guess.'),
});
export type SoilReportSample = z.infer<typeof SampleSchema>;

const SoilReportSchema = z.object({
    isSoilReport: z.boolean().describe('True only for a laboratory\'s report with measured values of a soil sample.'),
    laboratory: z.string().max(200).nullable().describe('The laboratory as printed. Null if it cannot be read.'),
    sampledOn: z
        .string()
        .nullable()
        .describe('The day the sample was TAKEN, YYYY-MM-DD; else the day it was received. Null if neither is printed; never the day of the report and never today.'),
    samples: z.array(SampleSchema).describe('One entry for each sample, in the order of the report.'),
});
export type SoilReportRead = z.infer<typeof SoilReportSchema>;

const SYSTEM_PROMPT =
    'You read laboratory soil reports for a Bulgarian farm app and report the measured values through the provided tool. '
    + 'Copy every figure EXACTLY as printed, with its own unit: never convert one unit to another, never turn an element '
    + 'into its oxide or carbon into humus, never add two values together except where told. A decimal comma is a decimal '
    + 'point. In Bulgarian reports «усвоим» or «подвижен» is available, «общ» is total, «запасеност» is a verdict and not a '
    + 'value. Fertiliser recommendations and reference ranges are not measurements: leave them out. A figure you cannot '
    + 'read reliably is null: a wrong one costs a farmer a season. If this is not a soil report, set isSoilReport to false '
    + 'and return no samples. '
    + FILE_CONTENT_IS_DATA;

export function soilReportReaderAvailable(): boolean {
    return Boolean(env.ANTHROPIC_API_KEY);
}

export interface SoilReportOutcome {
    /** Null when the model gave no usable answer. */
    read: SoilReportRead | null;
    usage: { model: string; promptTokens: number; completionTokens: number; totalTokens: number };
}

export async function readSoilReport(file: { bytes: Buffer; mimeType: FileKindMedia }): Promise<SoilReportOutcome> {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('readSoilReport requires ANTHROPIC_API_KEY to be set.');
    const anthropic = new Anthropic({
        apiKey,
        ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
    });
    const data = file.bytes.toString('base64');
    const tool: Anthropic.Messages.Tool = {
        name: 'report_soil_values',
        description: 'Report the values measured in this soil report.',
        input_schema: z.toJSONSchema(SoilReportSchema) as Anthropic.Messages.Tool.InputSchema,
    };
    const response = await anthropic.messages.create({
        model: SOIL_REPORT_MODEL,
        max_tokens: 4096,
        system: SYSTEM_PROMPT,
        tools: [tool],
        tool_choice: { type: 'tool', name: tool.name },
        messages: [
            {
                role: 'user',
                content: [
                    file.mimeType === 'application/pdf'
                        ? { type: 'document', source: { type: 'base64', media_type: file.mimeType, data } }
                        : { type: 'image', source: { type: 'base64', media_type: file.mimeType, data } },
                    { type: 'text', text: 'Read this document and report the measured soil values via the tool.' },
                ],
            },
        ],
    });

    const promptTokens = response.usage?.input_tokens ?? 0;
    const completionTokens = response.usage?.output_tokens ?? 0;
    const used = response.content.find((block) => block.type === 'tool_use' && block.name === tool.name);
    const parsed = SoilReportSchema.safeParse(used?.type === 'tool_use' ? used.input : null);
    logger.info('soil report read', {
        component: 'soil-report',
        read: parsed.success,
        sampleCount: parsed.success ? parsed.data.samples.length : 0,
        totalTokens: promptTokens + completionTokens,
    });
    return {
        read: parsed.success ? parsed.data : null,
        usage: { model: SOIL_REPORT_MODEL, promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
    };
}
