/**
 * How long a downloaded КАИС OpenData settlement archive is reused — the
 * import's rule, shared with the lookup by identifier (#3307). Pure: no I/O.
 *
 * КАИС regenerates its archives per oblast on a rolling cycle of about two to
 * four weeks (measured 2026-07-13, `docs/implementation-notes/2026-07-13-
 * cadastre-opendata-import.md`), so an archive fetched within the last 14 days
 * is reused instead of walking the portal again.
 *
 * @module lib/cadastre/archive-freshness
 */

/** Reuse a cached settlement archive fetched within this many days. */
export const CADASTRE_ARCHIVE_TTL_DAYS = 14;

const CADASTRE_ARCHIVE_TTL_MS = CADASTRE_ARCHIVE_TTL_DAYS * 86_400_000;

/**
 * True while an archive fetched at `fetchedAt` is still reused rather than
 * fetched again. The lookup applies it to the archive its index was built
 * from, so an index never outlives the window its archive is reused for.
 */
export function isCadastreArchiveFresh(fetchedAt: Date, now: number = Date.now()): boolean {
    return now - fetchedAt.getTime() < CADASTRE_ARCHIVE_TTL_MS;
}
