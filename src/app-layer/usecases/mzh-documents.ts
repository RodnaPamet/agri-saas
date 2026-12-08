/**
 * Newly published МЗХ documents, for the phone's «Начало» (#3308, owner
 * 2026-12-03).
 *
 * The rows are the ones `source-document-discovery` records daily: a document
 * that appeared on one of МЗХ's watched listing pages after watching began.
 * This reads the newest of them with the one-line summary that job's analysis
 * stored, and nothing else of the analysis — its "what is new" and its
 * integration suggestions are advice to the Agrent owner about the product, and
 * they are not stored anywhere this could reach.
 *
 * ## Baseline rows are never listed
 *
 * A listing's first crawl records everything already on it as `baseline` —
 * years of back catalogue that was never news. Listing it would put a 2017
 * bulletin on a farmer's home screen as if it had just appeared.
 *
 * ## Global data, read with the global client
 *
 * `SourceDocumentDiscovery` has no tenant (a publication is one fact for every
 * farm) and no row-level security, so there is no tenant to bind; see
 * `no-direct-prisma`'s entry for this file. The route still resolves the
 * caller's membership first, and any member may read: this is national
 * reference data, not the farm's.
 *
 * @module app-layer/usecases/mzh-documents
 */
import { assertCanRead } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import {
    MZH_DOCUMENTS_MAX_LIMIT,
    type MzhDocument,
    type MzhDocumentsResponse,
} from '@/app-layer/schemas/mzh-documents.schemas';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { isMzhHost } from '@/lib/sources/mzh-listings';
import { mzhSeriesLabel } from '@/lib/sources/mzh-series-label';
import { mzhTopics, mzhTopicsFor } from '@/lib/sources/mzh-topics';

/**
 * The link as the contract states it: absolute `https:`, on МЗХ's own site.
 *
 * Every stored URL passed the listing parser's host check, but the parser
 * keeps the scheme the PAGE wrote, so an `http://` href would be stored as
 * one. МЗХ serves the same paths over HTTPS, so the reader upgrades rather
 * than drops it. Anything else — another scheme, another host, not a URL —
 * cannot have come from that parser, and a link on a farmer's home screen is
 * the last place to trust a row nobody can account for: it is refused rather
 * than served, and reported. Same host rule as the parser (`isMzhHost`), so
 * the two cannot disagree.
 */
export function asHttpsUrl(raw: string): string | null {
    try {
        const u = new URL(raw);
        if (!isMzhHost(u.hostname)) return null;
        if (u.protocol === 'http:') u.protocol = 'https:';
        return u.protocol === 'https:' ? u.toString() : null;
    } catch {
        return null;
    }
}

/**
 * The newest non-baseline documents, newest first.
 *
 * `limit` is the route's already-validated 1..100; it is clamped again here so
 * a second caller cannot turn a bad number into an unbounded read.
 */
export async function listMzhDocuments(
    ctx: RequestContext,
    limit: number,
    // The back catalogue too (#3398, owner 2026-12-06): the «МЗХ» page's
    // archive. «Начало» never asks, so a 2017 bulletin is never its news.
    { archive = false }: { archive?: boolean } = {},
): Promise<MzhDocumentsResponse> {
    assertCanRead(ctx);
    const take = Math.min(Math.max(Math.trunc(limit) || 1, 1), MZH_DOCUMENTS_MAX_LIMIT);

    const rows = await prisma.sourceDocumentDiscovery.findMany({
        where: archive ? {} : { baseline: false },
        // Every document one discovery run finds is stamped with that run's
        // instant (`foundAt` in the job), so ties on `firstSeenAt` are the
        // NORMAL case. `id` breaks them, which keeps the order — and with it
        // the ETag — the same on every read.
        //
        // ASCENDING, because that is the order the run inserted them in:
        // Prisma generates `cuid()` ids itself, and a cuid begins with its
        // timestamp and a per-process counter, so a row inserted later sorts
        // later. The job inserts listing by listing (`MZH_LISTINGS` order),
        // each listing in МЗХ's own page order — newest first on its dated
        // pages. Descending would turn every batch upside down: bulletin №33
        // above №34. The integration suite pins this on the real client.
        orderBy: [{ firstSeenAt: 'desc' }, { id: 'asc' }],
        take,
        select: {
            id: true, series: true, title: true, url: true, firstSeenAt: true, baseline: true,
            keyPoints: true, keyPointsAt: true,
        },
    });

    // One lookup per SERIES, not per row: a page of a hundred is a handful of
    // series. The catalogue is cached per process, so this is map reads.
    const labels = new Map<string, string>();
    for (const series of new Set(rows.map((r) => r.series))) {
        labels.set(series, await mzhSeriesLabel(series));
    }

    const documents: MzhDocument[] = [];
    for (const row of rows) {
        const url = asHttpsUrl(row.url);
        if (!url) {
            logger.warn('mzh-documents.unusable_url', { component: 'mzh-documents', id: row.id });
            continue;
        }
        documents.push({
            id: row.id,
            series: row.series,
            seriesLabel: labels.get(row.series) ?? row.series,
            title: row.title,
            url,
            firstSeenAt: row.firstSeenAt.toISOString(),
            // Retired (owner, 2026-12-08, #3457): «Обобщи» replaced it. Sent
            // as null so a client that still reads it shows the title alone.
            summary: null,
            keyPoints: row.keyPointsAt && row.keyPoints.length > 0 ? row.keyPoints : null,
            baseline: row.baseline,
            // The key points stand in for the summary the rules used to read.
            topics: mzhTopicsFor({ series: row.series, title: row.title, summary: row.keyPoints.join(' ') || null }),
        });
    }
    return { documents, topics: await mzhTopics() };
}
