/**
 * What a partial-number search accepts, and the order it answers in (#3424).
 *
 * The phone's orthophoto map searches by number. A FULL cadastral number has
 * its own lookup (`cadastre-parcel-lookup.ts`); this is the other half — the
 * owner's ruling of 2026-12-07 that the search also finds PARTIAL numbers,
 * for both kinds a farmer types:
 *
 *   - a cadastral number, «ЕКАТТЕ.масив.имот»: STARTS-WITH, in the settlement
 *     the first five digits name, anywhere in Bulgaria — «20688.13» is every
 *     имот of масив 13 in Дерманци;
 *   - a ФБ (физически блок), «ЕКАТТЕ-номер»: STARTS-WITH over МЗХ's blocks —
 *     «20688-136» is ФБ 20688-136, 20688-1360 … 20688-1369.
 *
 * Both need the ЕКАТТЕ. КАИС publishes per settlement and is indexed per
 * settlement, so a prefix without one names no archive to read; and a ФБ
 * number without its settlement is not a ФБ number.
 *
 * The separator is what tells the two apart, and it is never rewritten: ФБ
 * keep their dashes and cadastral numbers their dots (owner, 2026-12-06).
 * Turning one into the other is how a ФБ search became a cadastral number
 * with one part too few, and found nothing.
 *
 * @module lib/cadastre/search-prefix
 */
import { normalizeCadastreIdentifier } from '@/lib/cadastre/identifier';

/** The most parcels or blocks one search answers with; `truncated` says when there were more. */
export const PARTIAL_SEARCH_MAX = 50;

/** ЕКАТТЕ, then dotted parts, the last of which may still be being typed. */
const CADASTRE_PREFIX_RE = /^[0-9]{5}(?:\.[0-9]*){0,2}$/;

/** ЕКАТТЕ, a dash, and the block's number or the start of it. */
const BLOCK_PREFIX_RE = /^[0-9]{5}-[0-9]{0,8}$/;

/**
 * A typed cadastral prefix, normalised as the lookup normalises an id (trim,
 * spaces out, a full-width dot to `.`), or null when it is not one. At most
 * the three parts of a cadastral number: «20688», «20688.», «20688.13»,
 * «20688.13.», «20688.13.2».
 */
export function parseCadastrePrefix(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const prefix = normalizeCadastreIdentifier(raw);
    return CADASTRE_PREFIX_RE.test(prefix) ? prefix : null;
}

/** A typed ФБ prefix, spaces out, or null when it is not «ЕКАТТЕ-digits». */
export function parseBlockPrefix(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const prefix = raw.replace(/\s+/g, '');
    return BLOCK_PREFIX_RE.test(prefix) ? prefix : null;
}

/**
 * Numbers in their parts' NUMERIC order, part by part: 20688.13.2 before
 * 20688.13.10, and ФБ 20688-9 before 20688-10. The strings sort otherwise —
 * «10» before «2» — and a farmer reading a list of a масив's имоти looks for
 * them in the order the plan numbers them. Leading zeros still count as text
 * when two parts are numerically equal, so the order is total.
 */
export function compareNumberParts(a: string, b: string): number {
    const pa = a.split(/[.-]/);
    const pb = b.split(/[.-]/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const x = pa[i];
        const y = pb[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        const nx = Number(x);
        const ny = Number(y);
        if (nx !== ny) return nx - ny;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}
