/**
 * «Обобщи» on an МЗХ document (owner, 2026-12-08, #3457): its key points,
 * written on the FIRST tap and kept, so every later tap — anyone's, on any
 * farm — is answered from the row at once.
 *
 * `SourceDocumentDiscovery` is GLOBAL reference data (no tenant), so it is
 * read and written with the global client; the route resolves the caller's
 * membership first, as the feed's does (`mzh-documents.ts`).
 *
 * Three outcomes besides the points, each something the phone says
 * differently:
 *   - `unreadable` — there is no text to read: a Word file, a page that will
 *     not load, a link that is not МЗХ's. Asking again will not help.
 *   - `unavailable` — the model could not be asked or did not answer usable
 *     points (not configured, platform budget spent, a failed call). Asking
 *     again later may.
 *   - null — no such document: the route's 404.
 *
 * The points are sanitised HERE (C.5): a model wrote them after reading a
 * document we do not control, and they are stored and shown to farmers.
 *
 * @module app-layer/usecases/mzh-key-points
 */
import { assertCanRead } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import { isMzhKeyPointsConfigured, MIN_POINTS, writeMzhKeyPoints, type MzhKeyPointsInput } from '@/app-layer/ai/mzh-key-points';
import { awaitFlight, failedRecently, rememberFailure, takeFlight } from '@/app-layer/ai/single-flight';
import { asHttpsUrl } from '@/app-layer/usecases/mzh-documents';
import { prisma } from '@/lib/prisma';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { readMzhDocumentText } from '@/lib/sources/mzh-document-text';

/** Longer than reading the document plus one model call. */
const LOCK_TTL_SECONDS = 120;
/**
 * How long a call that gave nothing usable is not repeated. The answer is
 * national, so one farmer's retry is every farmer's bill; an hour rather than
 * a day, because the same null also covers a provider that was briefly down.
 */
const FAILURE_TTL_SECONDS = 60 * 60;

export type MzhKeyPointsOutcome =
    | { state: 'ok'; points: string[] }
    | { state: 'unreadable' }
    | { state: 'unavailable' };

export interface MzhKeyPointsDeps {
    readText?: (url: string) => Promise<string | null>;
    write?: (doc: MzhKeyPointsInput) => Promise<string[] | null>;
    configured?: () => boolean;
    now?: () => Date;
}

export async function keyPointsForMzhDocument(
    ctx: RequestContext,
    id: string,
    deps: MzhKeyPointsDeps = {},
): Promise<MzhKeyPointsOutcome | null> {
    assertCanRead(ctx);
    const row = await prisma.sourceDocumentDiscovery.findUnique({
        where: { id },
        select: { id: true, url: true, series: true, title: true, keyPoints: true, keyPointsAt: true },
    });
    if (!row) return null;
    if (row.keyPointsAt && row.keyPoints.length > 0) return { state: 'ok', points: row.keyPoints };

    if (!(deps.configured ?? isMzhKeyPointsConfigured)()) return { state: 'unavailable' };
    // Only МЗХ's own documents are fetched: the same rule the feed applies
    // before it hands a link to a farmer.
    const url = asHttpsUrl(row.url);
    if (!url) return { state: 'unreadable' };

    const flightKey = `mzh-key-points:${id}`;
    if (await failedRecently(flightKey)) return { state: 'unavailable' };

    const kept = async (): Promise<MzhKeyPointsOutcome | null> => {
        const now = await prisma.sourceDocumentDiscovery.findUnique({ where: { id }, select: { keyPoints: true } });
        return now && now.keyPoints.length > 0 ? { state: 'ok', points: now.keyPoints } : null;
    };

    // One reader at a time per document: two farmers tapping at once share one
    // model call, the second waiting for what the first is writing.
    const flight = await takeFlight(flightKey, LOCK_TTL_SECONDS);
    if (!flight.acquired) {
        return (
            (await awaitFlight<MzhKeyPointsOutcome>(
                async () => (await kept()) ?? ((await failedRecently(flightKey)) ? { state: 'unavailable' } : null),
            )) ?? { state: 'unavailable' }
        );
    }
    try {
        // The previous holder may have finished between our read and our turn.
        const already = await kept();
        if (already) return already;

        const text = await (deps.readText ?? ((u: string) => readMzhDocumentText(u)))(url);
        if (!text) return { state: 'unreadable' };

        const written = await (deps.write ?? writeMzhKeyPoints)({ series: row.series, title: row.title, url, text });
        const points = (written ?? []).map((p) => sanitizePlainText(p)).filter((p) => p.length > 0);
        if (points.length < MIN_POINTS) {
            await rememberFailure(flightKey, FAILURE_TTL_SECONDS);
            return { state: 'unavailable' };
        }

        // The first writer still wins, for the case the lock cannot cover
        // (no Redis): the row keeps one answer and everybody is shown it.
        const stored = await prisma.sourceDocumentDiscovery.updateMany({
            where: { id, keyPointsAt: null },
            data: { keyPoints: points, keyPointsAt: (deps.now ?? (() => new Date()))() },
        });
        return (stored.count === 0 ? await kept() : null) ?? { state: 'ok', points };
    } finally {
        await flight.release();
    }
}
