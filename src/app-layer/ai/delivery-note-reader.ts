/**
 * Reading a delivery note into the goods that arrived (#3899).
 *
 * SERVER-ONLY. One FORCED tool with a Zod schema, as `invoice-reader.ts`. It
 * reports what is printed, packs included, and does no arithmetic: 20 bags of
 * 25 kg come back as 20, a bag, and 25 kg, and `usecases/delivery-note.ts`
 * makes 500 kg of them, where a test can hold it.
 *
 * It proposes and never writes: each line opens «Нова доставка» filled, and
 * the person saves it.
 */
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import { STOCK_UNIT_KEYS } from '@/app-layer/ai/assistant/draft-fields';
import { CreateItemSchema } from '@/app-layer/schemas/catalog.schemas';
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';

import { FILE_CONTENT_IS_DATA } from './file-content-is-data';
import type { FileKindMedia } from './file-kind-reader';

/** A table of small print: the model that reads invoices, not the one that tells files apart. */
export const DELIVERY_NOTE_MODEL = 'claude-sonnet-4-6';

const LineSchema = z.object({
    productName: z.string().min(1).max(200).describe('The product as printed, without its quantity and its price.'),
    category: CreateItemSchema.shape.category
        .nullable()
        .describe('What it is. PESTICIDE is any plant protection product. Null when you are not sure.'),
    quantity: z.number().positive().describe('The quantity as printed. For goods in packs, how many packs.'),
    unit: z
        .enum([...STOCK_UNIT_KEYS, 'pack'])
        .describe('The unit as printed. "pack" for a bag, a canister, a box or a big bag; "each" for single pieces.'),
    packSize: z.number().positive().nullable().describe('How much is in ONE pack, only when it is printed. Null otherwise; never guess.'),
    packUnit: z.enum(STOCK_UNIT_KEYS).nullable().describe('The unit of packSize.'),
    unitPrice: z.number().nonnegative().nullable().describe('The price for one unit or one pack, as printed. Null when there is none.'),
    lineTotal: z.number().nonnegative().nullable().describe('The total of the line, as printed. Null when there is none. Never calculate it.'),
});
export type DeliveryNoteLine = z.infer<typeof LineSchema>;

const DeliveryNoteSchema = z.object({
    isDeliveryNote: z
        .boolean()
        .describe('True for a delivery note, a goods receipt or an invoice that lists goods with their quantities.'),
    supplier: z.string().max(200).nullable().describe('Who delivered, as printed. Null if it cannot be read.'),
    receivedOn: z.string().nullable().describe('The day of the document, YYYY-MM-DD. Null if it cannot be read; never today\'s date.'),
    currency: z.string().max(8).nullable().describe('The currency of the prices as printed, "EUR" for €/евро. Null when there are no prices.'),
    lines: z.array(LineSchema).describe('One entry for each product that arrived. Services, transport and pallets are not products.'),
    unreadableLineCount: z.number().int().min(0).describe('How many product lines you could see and not read reliably.'),
});
export type DeliveryNoteRead = z.infer<typeof DeliveryNoteSchema>;

const SYSTEM_PROMPT =
    'You read delivery notes for a Bulgarian farm app and report the goods that arrived through the provided tool. '
    + 'Report everything EXACTLY as printed: never convert units or currencies, never multiply packs, never add VAT. '
    + 'A phone photo of a paper is often skewed, shadowed or partly cut off, and a confidently wrong quantity costs a '
    + 'farmer more than an unread one: leave out a line you cannot read reliably and count it in unreadableLineCount. '
    + 'If the document lists no delivered goods, set isDeliveryNote to false and return no lines. Never invent a supplier, a '
    + 'day or a pack size. '
    + FILE_CONTENT_IS_DATA;

export function deliveryNoteReaderAvailable(): boolean {
    return Boolean(env.ANTHROPIC_API_KEY);
}

export interface DeliveryNoteOutcome {
    /** Null when the model gave no usable answer. */
    read: DeliveryNoteRead | null;
    usage: { model: string; promptTokens: number; completionTokens: number; totalTokens: number };
}

export async function readDeliveryNote(file: { bytes: Buffer; mimeType: FileKindMedia }): Promise<DeliveryNoteOutcome> {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('readDeliveryNote requires ANTHROPIC_API_KEY to be set.');
    const anthropic = new Anthropic({
        apiKey,
        ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
    });
    const data = file.bytes.toString('base64');
    const tool: Anthropic.Messages.Tool = {
        name: 'report_delivered_goods',
        description: 'Report the goods read from this delivery note.',
        input_schema: z.toJSONSchema(DeliveryNoteSchema) as Anthropic.Messages.Tool.InputSchema,
    };
    const response = await anthropic.messages.create({
        model: DELIVERY_NOTE_MODEL,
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
                    { type: 'text', text: 'Read this document and report the delivered goods via the tool.' },
                ],
            },
        ],
    });

    const promptTokens = response.usage?.input_tokens ?? 0;
    const completionTokens = response.usage?.output_tokens ?? 0;
    const used = response.content.find((block) => block.type === 'tool_use' && block.name === tool.name);
    const parsed = DeliveryNoteSchema.safeParse(used?.type === 'tool_use' ? used.input : null);
    logger.info('delivery note read', {
        component: 'delivery-note',
        read: parsed.success,
        lineCount: parsed.success ? parsed.data.lines.length : 0,
        totalTokens: promptTokens + completionTokens,
    });
    return {
        read: parsed.success ? parsed.data : null,
        usage: { model: DELIVERY_NOTE_MODEL, promptTokens, completionTokens, totalTokens: promptTokens + completionTokens },
    };
}
