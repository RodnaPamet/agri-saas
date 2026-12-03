/**
 * КАИС OpenData settlement archives — the ONE place a «поземлени имоти» ZIP is
 * resolved, shared by the `cadastre-import` job and the `cadastre-lookup-index`
 * job (#3307).
 *
 * Moved here from `cadastre-import.ts` unchanged, so the lookup reuses the
 * import's download path rather than a copy of it: the same cache-first read of
 * the global `CadastreArchive` row, the same 14-day reuse window, the same
 * `CadastreOpenDataClient` with its timeouts, size cap and walk budget, and the
 * same storage key shape. A second copy would be free to drift on exactly the
 * properties that keep the OpenData portal's load down. The 14-day rule itself
 * is `@/lib/cadastre/archive-freshness`, pure, so the lookup's request path can
 * apply it without importing this module.
 *
 * @module app-layer/jobs/cadastre-archive
 */
import crypto from 'node:crypto';

import { prisma } from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import { logger } from '@/lib/observability/logger';
import type { CadastreOpenDataClient } from '@/lib/cadastre/opendata-client';
import { isCadastreArchiveFresh } from '@/lib/cadastre/archive-freshness';
import type { ParsedParcel } from '@/lib/spatial/parse';

export interface ResolvedCadastreArchive {
    /** The ZIP bytes («поземлени имоти.zip»). */
    buffer: Buffer;
    /** Served from the `CadastreArchive` cache rather than fetched from КАИС. */
    cached: boolean;
    /** `CadastreArchive.fetchedAt` of the bytes returned — their freshness stamp. */
    fetchedAt: Date;
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    return Buffer.concat(chunks);
}

/** Are the parcels' coordinates in projected metres (magnitude ≫ WGS84 range)? */
export function looksProjected(parcels: ReadonlyArray<ParsedParcel>): boolean {
    for (const p of parcels.slice(0, 4)) {
        for (const poly of p.geometry.coordinates) {
            for (const ring of poly) {
                for (const [x, y] of ring) {
                    if (Math.abs(x) > 180 || Math.abs(y) > 90) return true;
                }
            }
        }
    }
    return false;
}

/**
 * Resolve + cache the land-parcels ZIP for one ЕКАТТЕ. Returns the bytes plus
 * whether they came from cache. Cache-first: a `CadastreArchive` row fetched
 * within the TTL reuses the stored ZIP.
 */
export async function resolveCadastreArchive(
    client: CadastreOpenDataClient,
    ekatte: string,
): Promise<ResolvedCadastreArchive> {
    const storage = getStorageProvider();
    const existing = await prisma.cadastreArchive.findUnique({ where: { ekatte } });
    if (existing && isCadastreArchiveFresh(existing.fetchedAt)) {
        try {
            const buffer = await streamToBuffer(storage.readStream(existing.storageKey));
            if (buffer.byteLength > 0) return { buffer, cached: true, fetchedAt: existing.fetchedAt };
        } catch (err) {
            // Named for this module, not for the import it moved out of: the
            // lookup index job reads the same cache, and a log line naming the
            // import would send whoever reads it to the wrong job.
            logger.warn('cadastre-archive.cache_read_failed', {
                component: 'cadastre-archive',
                ekatte,
                error: err instanceof Error ? err.message : String(err),
            });
            // fall through to a fresh fetch
        }
    }

    const fetched = await client.fetchArchive(ekatte);
    // GLOBAL cache key (no tenant — the archive is public data shared across
    // tenants, like SoilSample). Written through the storage abstraction.
    const storageKey = `cadastre-opendata/${ekatte}/${crypto.randomUUID()}.zip`;
    const writeResult = await storage.write(storageKey, fetched.buffer, { mimeType: 'application/zip' });
    const fetchedAt = new Date();
    await prisma.cadastreArchive.upsert({
        where: { ekatte },
        create: {
            ekatte,
            sourceDate: new Date(fetched.sourceDate),
            storageKey,
            sizeBytes: writeResult.sizeBytes,
            sourcePath: fetched.sourcePath,
            fetchedAt,
        },
        update: {
            sourceDate: new Date(fetched.sourceDate),
            storageKey,
            sizeBytes: writeResult.sizeBytes,
            sourcePath: fetched.sourcePath,
            fetchedAt,
        },
    });
    return { buffer: fetched.buffer, cached: false, fetchedAt };
}
