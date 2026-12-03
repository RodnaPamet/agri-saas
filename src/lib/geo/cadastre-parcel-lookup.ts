/**
 * Cadastre parcels BY IDENTIFIER — parsing the request of
 * `GET /api/t/{tenantSlug}/cadastre/parcels/lookup?ids=` (#3307). No I/O.
 *
 * The lookup's source is КАИС OpenData now (`@/app-layer/usecases/cadastre-
 * lookup`, `@/lib/cadastre/lookup-index`); the АГКК ArcGIS `where` clause this
 * module used to build is gone with it, because that layer answers 403 to every
 * query from production (#3314, #3325).
 *
 * ## Where a caller's text goes now
 *
 * Nowhere it can be interpreted. A valid id is compared by EXACT string
 * equality with the normalised identifiers stored in the index — a bound
 * parameter in an indexed `IN (…)`, never a pattern, never SQL text. And only
 * `\d{5}\.\d+\.\d+` gets that far: `parseLookupIds` admits nothing else (the
 * КАИС identifier rule in `@/lib/cadastre/identifier`, anchored at both ends,
 * no `m` flag, and `\d` without `u` is ASCII-only), so a valid id holds ASCII
 * digits and dots and nothing more. Everything else is returned to the caller
 * in `invalid` and never travels further.
 *
 * @module lib/geo/cadastre-parcel-lookup
 */
import { isValidCadastreIdentifier, normalizeCadastreIdentifier } from '@/lib/cadastre/identifier';

/** Distinct valid ids one request may look up. Over it is a 400 (`CADASTRE_TOO_MANY_IDS`). */
export const CADASTRE_LOOKUP_MAX_IDS = 20;

declare const CADASTRE_IDENTIFIER: unique symbol;

/** A normalised, validated `ЕКАТТЕ.масив.имот` identifier. Minted only by `parseLookupIds`. */
export type CadastreIdentifier = string & { readonly [CADASTRE_IDENTIFIER]: true };

export interface ParsedLookupIds {
    /** Normalised valid ids, each once, in the order they first appeared. */
    valid: CadastreIdentifier[];
    /**
     * Entries that are not an identifier, exactly as they were received
     * (after URL decoding, before trimming), each once, in first-appearance
     * order. Blank entries are dropped rather than reported.
     */
    invalid: string[];
}

/**
 * Parse every `ids` value of a request — `getAll('ids')`, so `ids=a,b` and
 * `ids=a&ids=b` are the same request. Each comma-separated entry is trimmed and
 * has its inner whitespace removed (`normalizeCadastreIdentifier`, which also
 * folds a full-width dot to `.`), then must be `\d{5}\.\d+\.\d+`. Leading zeros
 * are significant and kept: `00134.1.1` and `134.1.1` are different strings,
 * and only the first is valid.
 */
export function parseLookupIds(values: readonly string[]): ParsedLookupIds {
    const valid: CadastreIdentifier[] = [];
    const invalid: string[] = [];
    const seenValid = new Set<string>();
    const seenInvalid = new Set<string>();
    for (const value of values) {
        for (const raw of value.split(',')) {
            const id = normalizeCadastreIdentifier(raw);
            if (id === '') continue;
            if (isValidCadastreIdentifier(id)) {
                if (!seenValid.has(id)) {
                    seenValid.add(id);
                    valid.push(id as CadastreIdentifier);
                }
            } else if (!seenInvalid.has(raw)) {
                seenInvalid.add(raw);
                invalid.push(raw);
            }
        }
    }
    return { valid, invalid };
}
