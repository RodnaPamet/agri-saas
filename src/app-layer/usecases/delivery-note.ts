/**
 * A delivery note into «Нова доставка», one filled form for each product
 * (#3899). Nothing is stored: not the paper, and not a delivery. The person
 * opens each line, checks it and saves it through `POST inventory/receipts`.
 *
 * A line has the shape of the assistant's own draft (`propose_stock_receipt`),
 * so the phone and the website open it with the form they already have.
 *
 * @module app-layer/usecases/delivery-note
 */
import { randomUUID } from 'crypto';

import { withAiBudget } from '@/app-layer/ai/budget-reservation';
import { ProposeStockReceiptArgs } from '@/app-layer/ai/assistant/propose';
import { isPhoto, mediaOfAttachedFile, readyForReading } from '@/app-layer/ai/attached-file';
import { estimateCostMicros } from '@/app-layer/ai/cost';
import {
    deliveryNoteReaderAvailable,
    readDeliveryNote,
    type DeliveryNoteLine,
    type DeliveryNoteRead,
} from '@/app-layer/ai/delivery-note-reader';
import { recordAiUsage } from '@/app-layer/ai/usage';
import { alreadyInCosts, type PaperLine } from '@/app-layer/usecases/already-in-costs';
import { assertCanWrite } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import { codedClientError } from '@/lib/errors/types';
import { isStoredAsEuro } from '@/lib/grain/currencies';
import { sanitizePlainText } from '@/lib/security/sanitize';

/** A lorry's note is a page or two; a longer PDF is a catalogue. */
export const DELIVERY_NOTE_MAX_PAGES = 5;
/** As many as a person will open one by one. */
export const DELIVERY_NOTE_MAX_LINES = 25;
/** Small print has to stay legible. */
const MAX_DIMENSION = 2048;
const TOKENS_PER_PHOTO = 2_000;
const TOKENS_PER_PAGE = 3_000;
const ANSWER_TOKENS = 4_096;

export interface DeliveryNoteWarning {
    /** Worded by the client. */
    code: 'DELIVERY_NOTE_LINES_UNREADABLE' | 'DELIVERY_NOTE_LINES_TRUNCATED' | 'DELIVERY_NOTE_PRICES_NOT_IN_EURO';
    params?: Record<string, number>;
}

export interface DeliveryNoteResult {
    /** Each one a draft of «Нова доставка». */
    lines: Record<string, unknown>[];
    /** The positions of the lines whose purchase is in «Разходи» already. */
    inCosts: number[];
    warnings: DeliveryNoteWarning[];
}

/** To a thousandth: what the packs multiply to is printed no finer. */
const round = (value: number, places: number) => Number(value.toFixed(places));

/** The quantity in a unit the store counts in. A pack of unknown size is counted as a piece. */
function amountOf(line: DeliveryNoteLine): { quantity: number; unitLabel: string } {
    if (line.unit !== 'pack') return { quantity: line.quantity, unitLabel: line.unit };
    if (line.packSize === null || line.packUnit === null) return { quantity: line.quantity, unitLabel: 'each' };
    return { quantity: round(line.quantity * line.packSize, 3), unitLabel: line.packUnit };
}

/** The price as the form takes it: the whole line, or one unit of it. */
function priceOf(line: DeliveryNoteLine): Record<string, number> {
    if (line.lineTotal !== null) return { totalCostAmount: round(line.lineTotal, 2) };
    if (line.unitPrice === null) return {};
    // A price for a pack is not a price for a kilogram of it.
    return line.unit === 'pack'
        ? { totalCostAmount: round(line.unitPrice * line.quantity, 2) }
        : { unitCostAmount: line.unitPrice };
}

/**
 * What the AI read, as the forms take it. A line that would not make a
 * delivery is counted and not proposed.
 *
 * Exported for its test: this is where packs become kilograms.
 */
export function proposedDeliveries(read: DeliveryNoteRead): Omit<DeliveryNoteResult, 'inCosts'> {
    const euro = read.currency !== null && isStoredAsEuro(read.currency);
    const supplier = read.supplier === null ? '' : sanitizePlainText(read.supplier).trim();
    const lines: Record<string, unknown>[] = [];
    let unreadable = read.unreadableLineCount;
    let notInEuro = 0;
    for (const line of read.lines.slice(0, DELIVERY_NOTE_MAX_LINES)) {
        const price = priceOf(line);
        const priced = Object.keys(price).length > 0;
        if (priced && !euro) notInEuro += 1;
        const whole = {
            productName: sanitizePlainText(line.productName).trim(),
            ...(line.category === null ? {} : { category: line.category }),
            ...amountOf(line),
            ...(euro ? price : {}),
            ...(supplier ? { supplier } : {}),
        };
        // A day it could not have come is left for the person to say.
        const dated = read.receivedOn === null ? null : ProposeStockReceiptArgs.safeParse({ ...whole, receivedAt: read.receivedOn });
        const draft = dated?.success ? dated : ProposeStockReceiptArgs.safeParse(whole);
        if (draft.success && whole.productName !== '') lines.push(draft.data);
        else unreadable += 1;
    }
    const warnings: DeliveryNoteWarning[] = [];
    if (read.lines.length > DELIVERY_NOTE_MAX_LINES) {
        warnings.push({
            code: 'DELIVERY_NOTE_LINES_TRUNCATED',
            params: { found: read.lines.length, proposed: DELIVERY_NOTE_MAX_LINES },
        });
    }
    if (unreadable > 0) warnings.push({ code: 'DELIVERY_NOTE_LINES_UNREADABLE', params: { count: unreadable } });
    if (notInEuro > 0) warnings.push({ code: 'DELIVERY_NOTE_PRICES_NOT_IN_EURO', params: { count: notInEuro } });
    return { lines, warnings };
}

/** The purchase a line would record, as `recordPurchase` makes it. */
function purchaseOf(line: Record<string, unknown>): PaperLine {
    const { quantity, unitCostAmount, totalCostAmount, receivedAt } = line as {
        quantity: number;
        unitCostAmount?: number;
        totalCostAmount?: number;
        receivedAt?: string;
    };
    return { day: receivedAt, total: totalCostAmount ?? (unitCostAmount === undefined ? undefined : unitCostAmount * quantity) };
}

const notRecognised = () =>
    codedClientError(422, 'DELIVERY_NOTE_NOT_RECOGNISED', 'No delivered goods could be read from this. Try a clearer photo of the whole page.');

export async function scanDeliveryNote(ctx: RequestContext, bytes: Buffer): Promise<DeliveryNoteResult> {
    assertCanWrite(ctx);
    if (!deliveryNoteReaderAvailable()) {
        throw codedClientError(503, 'DELIVERY_NOTE_UNAVAILABLE', 'Reading delivery notes is not configured on this installation.');
    }
    const mimeType = mediaOfAttachedFile(bytes);
    const ready = await readyForReading(bytes, mimeType, {
        component: 'delivery-note',
        subjectId: ctx.tenantId,
        maxPages: DELIVERY_NOTE_MAX_PAGES,
        maxDimension: MAX_DIMENSION,
    });
    if (ready === null) {
        throw codedClientError(413, 'DELIVERY_NOTE_TOO_MANY_PAGES', `That PDF has more than ${DELIVERY_NOTE_MAX_PAGES} pages.`, {
            limitPages: DELIVERY_NOTE_MAX_PAGES,
        });
    }
    const estimate = (isPhoto(mimeType) ? TOKENS_PER_PHOTO : ready.pages * TOKENS_PER_PAGE) + ANSWER_TOKENS;
    const read = await withAiBudget(ctx, estimate, async () => {
        const outcome = await readDeliveryNote({ bytes: ready.bytes, mimeType });
        // Whatever was read: a paper it could not make out still cost the tokens.
        await recordAiUsage(ctx, {
            task: 'delivery-note',
            model: outcome.usage.model,
            backend: 'claude',
            promptTokens: outcome.usage.promptTokens,
            completionTokens: outcome.usage.completionTokens,
            totalTokens: outcome.usage.totalTokens,
            costMicros: estimateCostMicros(outcome.usage.model, outcome.usage),
            cacheHit: false,
            // Random: a hash would let the ledger recognise a paper nobody kept.
            promptHash: randomUUID(),
        });
        return outcome.read;
    });
    if (read === null || !read.isDeliveryNote) throw notRecognised();
    const result = proposedDeliveries(read);
    if (result.lines.length === 0) throw notRecognised();
    return { ...result, inCosts: await alreadyInCosts(ctx, result.lines.map(purchaseOf)) };
}
