/** A delivery note into filled deliveries (#3899). */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { STOCK_UNIT_KEYS } from '@/app-layer/ai/assistant/draft-fields';
import { CreateItemSchema } from '@/app-layer/schemas/catalog.schemas';
import { codedErrorResponses, op, UPLOAD_BODY_LIMIT_413, UPLOAD_LENGTH_REQUIRED_411 } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

export const DeliveryNoteLineSchema = z
    .object({
        productName: z.string().openapi({ description: 'As printed. The form looks for it among the farm\'s products, and offers a new one.' }),
        category: CreateItemSchema.shape.category.optional(),
        quantity: z.number(),
        unitLabel: z.enum(STOCK_UNIT_KEYS).openapi({
            description: 'The key of the unit. Packs of a printed size are already multiplied out; of an unknown size they are `each`.',
        }),
        unitCostAmount: z.number().optional().openapi({ description: 'Euro, for one `unitLabel`. Never together with `totalCostAmount`.' }),
        totalCostAmount: z.number().optional().openapi({ description: 'Euro, for the whole line.' }),
        supplier: z.string().optional(),
        receivedAt: z.string().optional().openapi({ format: 'date', description: 'The day of the document, when it could be read.' }),
    })
    .openapi('DeliveryNoteLine');

export const DeliveryNoteResultSchema = z
    .object({
        lines: z.array(DeliveryNoteLineSchema),
        inCosts: z.array(z.number().int()).openapi({
            description:
                'The positions in `lines` whose purchase is in the costs already: the same total on the same day, as when the '
                + 'invoice was read first. Open the form for such a line with `recordPurchase` off. A hint: nothing is refused.',
        }),
        warnings: z
            .array(
                z
                    .object({
                        code: z.enum([
                            'DELIVERY_NOTE_LINES_UNREADABLE',
                            'DELIVERY_NOTE_LINES_TRUNCATED',
                            'DELIVERY_NOTE_PRICES_NOT_IN_EURO',
                        ]),
                        params: z.record(z.string(), z.number()).optional(),
                    })
                    .openapi('DeliveryNoteWarning'),
            )
            .openapi({ description: 'A code and its figures; the client words them. A client that does not know one says that the paper should be checked.' }),
    })
    .openapi('DeliveryNoteResult');

export function registerDeliveryNotePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/inventory/note-scan',
        operationId: 'scanDeliveryNote',
        summary: 'Read a delivery note into filled deliveries',
        description:
            'Send ONE photo (JPEG, PNG, WebP) or PDF of at most 10 MB and 5 pages. The answer has one line for each product, in the '
            + 'shape «Нова доставка» opens with.\n\n'
            + '**Nothing is stored:** not the file, and not a delivery. The person checks each line and saves it through '
            + '`POST /inventory/receipts`.\n\n'
            + 'Prices are euro or absent; a price in another currency is left out and counted in `warnings`.\n\n'
            + 'Requires the INVENTORY module, the right to write, the AI consent (403 `AI_CONSENT_REQUIRED`) and the farm\'s AI '
            + 'budget; 20 requests per hour per caller.',
        tags: ['Inventory'],
        params: TenantParams,
        bodyContentType: 'multipart/form-data',
        body: z.object({ file: z.string().openapi({ format: 'binary' }) }).openapi('DeliveryNoteRequest'),
        success: { status: 200, description: 'The lines, none of them saved.', schema: DeliveryNoteResultSchema },
        extraResponses: codedErrorResponses({
            400: '`FILE_EMPTY`, `FILE_TOO_LARGE`, `FILE_TYPE_NOT_ALLOWED` (by what the bytes are), or `INVALID_BODY` when there is no `file`.',
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: `${UPLOAD_BODY_LIMIT_413} \`DELIVERY_NOTE_TOO_MANY_PAGES\` — a PDF of more than 5 pages.`,
            422: '`DELIVERY_NOTE_NOT_RECOGNISED` — no delivered goods could be read from it. Ask for a clearer photo.',
            503: '`DELIVERY_NOTE_UNAVAILABLE` — this installation has no AI to read with.',
        }),
    });
}
