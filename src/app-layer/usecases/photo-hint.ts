/**
 * «Предположение на ИИ» — a cautious hint from one crop photo (P10.8, OD28).
 *
 * A farmer takes or picks a photo, typically of a crop problem, and gets back
 * what is visible, up to three POSSIBLE causes and what to check. It is a
 * suggestion: never a diagnosis, never a prescription, never a pesticide dose.
 *
 * ## Nothing is stored
 *
 * The photo is held in memory for the length of this request and then
 * dropped: no `FileRecord`, no storage write, no row holding the hint. What
 * survives the request is ONE `AiUsageEvent` row (tokens and model — the
 * spend ledger every AI path writes, keyed by a random correlation id rather
 * than anything derived from the photo) and two content-free usage counters
 * the client sends. That is the retention answer, and it is why this is the
 * record-less upload shape: `scanOrRefuse` on the bytes BEFORE anything reads
 * them, because there is no stored record whose `scanStatus` a download gate
 * could consult later.
 *
 * ## The order is the cost argument
 *
 *   cheap shape checks → backend configured? → budget (OD11) → AV scan
 *     → strip metadata + downscale → model → ledger → dose filter
 *
 * The budget runs BEFORE the scan so an unverified farm costs neither a scan
 * nor a decode. The scan runs BEFORE the strip, because the strip decodes the
 * caller's bytes with libvips and the decoder is the attack surface
 * (`direct-message-photos.ts` has the long version). The strip runs before
 * the model because a field photo carries GPS, and the parcel's location must
 * not travel to a third party with it.
 *
 * ## Budget: the TENANT's, which is where OD11 lives
 *
 * `assertAiBudget` carries P3.5f's rule — a SaaS farm that is not verified has
 * NO budget, whatever its plan — so OD11 is not re-implemented here, it is
 * inherited. The ledger write follows EVERY model call, including one whose
 * answer could not be parsed, because those tokens were spent too.
 *
 * ## Not behind PAST_DUE
 *
 * `RestrictedCapability` names what a past-due farm stops doing, and a hint
 * matches none of them: `upload` is "the map stays; new imagery and documents
 * do not", i.e. storing bytes, and this stores none. Adding a capability is a
 * product decision (#1325 was owner-ruled), not something to do in passing.
 *
 * @module app-layer/usecases/photo-hint
 */
import { randomUUID } from 'crypto';

import type { RequestContext } from '@/app-layer/types';
import { withAiBudget } from '@/app-layer/ai/budget-reservation';
import { recordAiUsage } from '@/app-layer/ai/usage';
import { estimateCostMicros } from '@/app-layer/ai/cost';
import {
    PHOTO_HINT_MEDIA,
    photoHintReaderAvailable,
    readPhotoHint,
    type PhotoHintMedia,
    type PhotoHintRead,
    type PhotoHintVerdict,
} from '@/app-layer/ai/photo-hint-reader';
import { classifyAdvisoryIntent } from '@/app-layer/ai/safety/classify-intent';
import { codedBadRequest, codedClientError } from '@/lib/errors/types';
import { stripImageMetadata } from '@/lib/images/strip-metadata';
import { resolveRequestLocale } from '@/lib/i18n/request-locale';
import type { Locale } from '@/lib/i18n/locales';
import { logger } from '@/lib/observability/logger';
import { sniffMimeType } from '@/lib/storage/mime-sniff';
import { scanOrRefuse } from '@/lib/upload/ingest';

/**
 * Cap on the upload. A phone photo is 2–6 MB; 8 MB was the retired `classify-photo`
 * job's cap too, and the image is downscaled before the model sees it, so a larger original
 * buys nothing but memory.
 */
export const PHOTO_HINT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Longest edge the model is sent. Beyond ~1568px the API downsamples anyway,
 * so a bigger image costs tokens and latency for no added detail.
 */
export const PHOTO_HINT_MAX_DIMENSION = 1568;

const ACCEPTED: ReadonlySet<string> = new Set(PHOTO_HINT_MEDIA);

/** The response. Carries no id: there is nothing stored to point at. */
export interface PhotoHint {
    verdict: PhotoHintVerdict;
    observations: string;
    possibleCauses: { name: string; likelihood: 'possible' | 'likely' }[];
    checks: string[];
    reasonIfCannotTell: string | null;
    /** The language the hint is written in — the caller's own. */
    locale: Locale;
    /**
     * How many sentences the dose filter removed. Non-zero means the model
     * wrote something this surface never shows; a client may say so.
     */
    withheld: number;
}

/**
 * Is this text something the hint must never show? Dosage and chemical-mixing
 * are `classifyAdvisoryIntent`'s two prescription intents; reusing it keeps ONE
 * definition of "a dose" in the product rather than a second regex that drifts.
 * Regulatory text is not a prescription and is left alone.
 */
export function isPrescriptive(text: string): boolean {
    const intent = classifyAdvisoryIntent(text);
    return intent === 'dosage' || intent === 'chemical-mixing';
}

/** Split into sentences, drop the prescriptive ones, count what went. */
export function withoutPrescriptions(text: string): { text: string; dropped: number } {
    const sentences = text.split(/(?<=[.!?…])\s+/).filter((s) => s.trim().length > 0);
    const kept = sentences.filter((s) => !isPrescriptive(s));
    return { text: kept.join(' ').trim(), dropped: sentences.length - kept.length };
}

/**
 * Turn the model's read into what the farmer sees.
 *
 * Exported so the filter is tested on its own: the property worth pinning is
 * that no field of the RESPONSE carries a dose, whichever field the model put
 * it in.
 */
export function toPhotoHint(read: PhotoHintRead | null, locale: Locale): PhotoHint {
    if (!read) {
        // No valid answer is reported as exactly that — never filled in.
        return {
            verdict: 'cannot_tell',
            observations: '',
            possibleCauses: [],
            checks: [],
            reasonIfCannotTell: null,
            locale,
            withheld: 0,
        };
    }

    let withheld = 0;
    const observations = withoutPrescriptions(read.observations);
    withheld += observations.dropped;

    const checks: string[] = [];
    for (const c of read.checks) {
        if (isPrescriptive(c)) withheld += 1;
        else checks.push(c.trim());
    }

    const possibleCauses = read.possibleCauses.filter((c) => {
        if (isPrescriptive(c.name)) {
            withheld += 1;
            return false;
        }
        return true;
    });

    let reasonIfCannotTell = read.reasonIfCannotTell?.trim() || null;
    if (reasonIfCannotTell && isPrescriptive(reasonIfCannotTell)) {
        withheld += 1;
        reasonIfCannotTell = null;
    }

    /*
     * A "hint" with no cause left is not a hint. Reporting it as one would show
     * a confident heading over an empty list, so it is honestly downgraded.
     */
    const verdict: PhotoHintVerdict =
        read.verdict === 'hint' && possibleCauses.length === 0 ? 'cannot_tell' : read.verdict;

    return {
        verdict,
        observations: observations.text,
        // Causes only accompany a hint; a model that listed some beside
        // "cannot tell" contradicted itself, and the verdict wins.
        possibleCauses: verdict === 'hint' ? possibleCauses : [],
        checks,
        reasonIfCannotTell: verdict === 'hint' ? null : reasonIfCannotTell,
        locale,
        withheld,
    };
}

/** Upper estimate for the budget reservation: one downscaled photo and its answer. */
const PHOTO_HINT_TOKENS = 2_000 + 1_024;

/** Raised when no vision backend is configured on this installation. */
function unavailable(): never {
    throw codedClientError(
        503,
        'PHOTO_HINT_UNAVAILABLE',
        'Photo hints are not configured on this installation.',
    );
}

export async function requestPhotoHint(
    ctx: RequestContext,
    input: { bytes: Buffer },
): Promise<PhotoHint> {
    // The shared upload codes — the same three every upload surface throws.
    if (input.bytes.byteLength === 0) {
        throw codedBadRequest('FILE_EMPTY', 'That file is empty.');
    }
    if (input.bytes.byteLength > PHOTO_HINT_MAX_BYTES) {
        throw codedBadRequest('FILE_TOO_LARGE', 'That photograph is too large.');
    }
    // SNIFFED, never the declared type: the magic number is the file.
    const sniffed = sniffMimeType(input.bytes);
    if (!sniffed || !ACCEPTED.has(sniffed)) {
        throw codedBadRequest('FILE_TYPE_NOT_ALLOWED', 'That is not a photograph we accept.');
    }
    const mimeType = sniffed as PhotoHintMedia;

    if (!photoHintReaderAvailable()) unavailable();

    // OD11 rides inside this: an unverified SaaS farm has no budget at all.
    // The ledger row is written inside too, before the reservation is released.
    const { read, locale } = await withAiBudget(ctx, PHOTO_HINT_TOKENS, async () => {
        await scanOrRefuse(input.bytes, {
            component: 'photo-hint',
            subjectId: ctx.tenantId,
            // Nobody else reads these bytes — they are never stored.
            exposure: 'private',
        });

        const stripped = await stripImageMetadata(input.bytes, mimeType, {
            component: 'photo-hint',
            maxDimension: PHOTO_HINT_MAX_DIMENSION,
        });

        const locale = resolveRequestLocale();
        const { read, usage } = await readPhotoHint(
            { bytes: stripped.bytes, mimeType },
            { locale },
        );

        await recordAiUsage(ctx, {
            task: 'photo-hint',
            model: usage.model,
            backend: 'claude',
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            totalTokens: usage.totalTokens,
            costMicros: estimateCostMicros(usage.model, usage),
            cacheHit: false,
            // A random correlation id. Never the bytes and never a hash of them:
            // a photo hash would let the ledger re-identify a photo nobody kept.
            promptHash: randomUUID(),
        });

        return { read, locale };
    });

    const hint = toPhotoHint(read, locale);
    logger.info('photo hint served', {
        component: 'photo-hint',
        tenantId: ctx.tenantId,
        verdict: hint.verdict,
        causes: hint.possibleCauses.length,
        withheld: hint.withheld,
        parsed: read !== null,
    });
    return hint;
}
