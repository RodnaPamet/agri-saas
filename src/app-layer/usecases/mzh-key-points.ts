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
import { asHttpsUrl } from '@/app-layer/usecases/mzh-documents';
import { prisma } from '@/lib/prisma';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { readMzhDocumentText } from '@/lib/sources/mzh-document-text';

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
    const text = await (deps.readText ?? ((u: string) => readMzhDocumentText(u)))(url);
    if (!text) return { state: 'unreadable' };

    const written = await (deps.write ?? writeMzhKeyPoints)({ series: row.series, title: row.title, url, text });
    const points = (written ?? []).map((p) => sanitizePlainText(p)).filter((p) => p.length > 0);
    if (points.length < MIN_POINTS) return { state: 'unavailable' };

    // The first writer wins: two farmers tapping at once both pay for a
    // model call, but the row keeps one answer and both are shown it.
    const stored = await prisma.sourceDocumentDiscovery.updateMany({
        where: { id, keyPointsAt: null },
        data: { keyPoints: points, keyPointsAt: (deps.now ?? (() => new Date()))() },
    });
    if (stored.count === 0) {
        const kept = await prisma.sourceDocumentDiscovery.findUnique({ where: { id }, select: { keyPoints: true } });
        if (kept && kept.keyPoints.length > 0) return { state: 'ok', points: kept.keyPoints };
    }
    return { state: 'ok', points };
}
