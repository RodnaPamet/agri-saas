/**
 * Which form an attached file belongs to (#3898; owner, 2026-12-25: «AI
 * recognises it», buttons only when it is unsure).
 *
 * Photos and PDFs only. The phone knows the rest by their type: a KML or a
 * shapefile is field boundaries, a spreadsheet is a document.
 *
 * ## Nothing is stored
 *
 * The file is held in memory for this one question and dropped, as a photo
 * hint's is. The app still has it, and sends it again to the form the person
 * opens, which has its own rules for keeping it. So there is no waiting room
 * for files that nobody decided to keep, and nothing of it for anybody else in
 * the farm to find. What is left is one row in the spend ledger.
 *
 * ## It opens a form, and only one the person has
 *
 * The answer is a word, never anything read from the file, and it does not
 * enter the conversation. `opens` lists the forms this person may use for such
 * a file; a kind that is not among them is answered as `unsure`.
 *
 * @module app-layer/usecases/file-kind
 */
import { randomUUID } from 'crypto';

import { withAiBudget } from '@/app-layer/ai/budget-reservation';
import { estimateCostMicros } from '@/app-layer/ai/cost';
import { ATTACHED_FILE_MAX_BYTES, isPhoto, mediaOfAttachedFile, readyForReading } from '@/app-layer/ai/attached-file';
import {
    fileKindReaderAvailable,
    readFileKind,
    type FileKind,
    type FileKindMedia,
} from '@/app-layer/ai/file-kind-reader';
import { deliveryNoteReaderAvailable } from '@/app-layer/ai/delivery-note-reader';
import { invoiceReaderAvailable } from '@/app-layer/ai/invoice-reader';
import { soilReportReaderAvailable } from '@/app-layer/ai/soil-report-reader';
import { photoHintReaderAvailable } from '@/app-layer/ai/photo-hint-availability';
import { sanitizeUntrusted } from '@/app-layer/ai/safety/sanitize-untrusted';
import { recordAiUsage } from '@/app-layer/ai/usage';
import { assertCanRead } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import { isModuleAvailable } from '@/app-layer/usecases/modules';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { sanitizePlainText } from '@/lib/security/sanitize';

export const FILE_KIND_MAX_BYTES = ATTACHED_FILE_MAX_BYTES;
export const FILE_KIND_MAX_WORDS = 500;
/** Enough to tell a page of figures from a leaf, at a third of a full read's cost. */
const MAX_DIMENSION = 1024;
/** Longer than any invoice we read. A longer PDF is asked about, not sent whole. */
const MAX_PAGES = 5;
const TOKENS_PER_PHOTO = 1_600;
const TOKENS_PER_PAGE = 3_000;
const ANSWER_TOKENS = 200;


export type FileForm = Exclude<FileKind, 'unsure'>;

export interface FileKindAnswer {
    kind: FileKind;
    /** The forms this person can open for this file. Never empty for somebody who may write. */
    opens: FileForm[];
}

/** The forms for a photo or a PDF that exist for this person, on this farm. */
async function formsFor(ctx: RequestContext, mimeType: FileKindMedia): Promise<FileForm[]> {
    const [grain, stock, hints] = await Promise.all([
        isModuleAvailable(ctx, 'GRAIN'),
        isModuleAvailable(ctx, 'INVENTORY'),
        isFeatureEnabled('ai.photo-hint', ctx.userId),
    ]);
    const forms: FileForm[] = [];
    if (ctx.permissions.canWrite && grain && invoiceReaderAvailable()) forms.push('invoice');
    if (ctx.permissions.canWrite && stock && deliveryNoteReaderAvailable()) forms.push('delivery');
    if (ctx.permissions.canWrite && soilReportReaderAvailable()) forms.push('soil');
    if (isPhoto(mimeType) && hints && photoHintReaderAvailable() && ctx.appPermissions.knowledge.view) {
        forms.push('plant');
    }
    if (ctx.permissions.canWrite) forms.push('document');
    return forms;
}

export async function recogniseFile(
    ctx: RequestContext,
    input: { bytes: Buffer; words: string },
): Promise<FileKindAnswer> {
    assertCanRead(ctx);
    const mimeType = mediaOfAttachedFile(input.bytes);

    const opens = await formsFor(ctx, mimeType);
    // Nothing to choose between, or nobody to ask.
    if (opens.length < 2 || !fileKindReaderAvailable()) return { kind: opens.length === 1 ? opens[0]! : 'unsure', opens };

    const ready = await readyForReading(input.bytes, mimeType, {
        component: 'file-kind',
        subjectId: ctx.tenantId,
        maxPages: MAX_PAGES,
        maxDimension: MAX_DIMENSION,
    });
    if (ready === null) return { kind: 'unsure', opens };
    const words = sanitizeUntrusted(sanitizePlainText(input.words)).slice(0, FILE_KIND_MAX_WORDS);

    const estimate = (isPhoto(mimeType) ? TOKENS_PER_PHOTO : ready.pages * TOKENS_PER_PAGE) + ANSWER_TOKENS;
    const read = await withAiBudget(ctx, estimate, async () => {
        const { kind, usage } = await readFileKind({ bytes: ready.bytes, mimeType, words });
        await recordAiUsage(ctx, {
            task: 'file-kind',
            model: usage.model,
            backend: 'claude',
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            totalTokens: usage.totalTokens,
            costMicros: estimateCostMicros(usage.model, usage),
            cacheHit: false,
            // A random id: a hash of the file would let the ledger recognise
            // a file nobody kept.
            promptHash: randomUUID(),
        });
        return kind;
    });
    const kind = read !== null && read !== 'unsure' && opens.includes(read) ? read : 'unsure';
    return { kind, opens };
}
