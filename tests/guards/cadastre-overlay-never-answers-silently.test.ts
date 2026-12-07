/**
 * The cadastre overlay must never answer an empty map with no reason (#3325),
 * and every reason it CAN give must have a reader.
 *
 * ## The defect this is about
 *
 * The route proxied the АГКК ArcGIS layer and turned every upstream failure
 * into an empty `200` FeatureCollection, "so the map degrades cleanly". That
 * layer answers 403 Forbidden to every query from production; the overlay drew
 * nothing for an unknown period, `…/parcels/config` still said
 * `configured: true`, and nobody reported it — an empty map is what an area
 * with nothing in it looks like.
 *
 * Two independent ways for that to come back, so two sections:
 *
 *   §1 the ROUTE grows a second way to answer, without a status beside it;
 *   §2 the SERVER gains a flag the CLIENT never reads — a write with no
 *      reader, which this repo has shipped three times (P9.3's replies,
 *      `resolvedAt` and `mutedAt`). A flag nothing renders is indistinguishable
 *      from the silence it was added to end.
 *
 * §2's population is DERIVED from the response schema, not listed here, so a
 * fifth flag is covered the moment it exists rather than when somebody
 * remembers to add it. Both sections print their denominator: a floor
 * separates zero from nonzero, and the reading is what shows a population
 * quietly shrinking.
 *
 * Each section carries a mutation proof over a crafted source, because every
 * real file is compliant today and a green run over compliant inputs says
 * nothing about whether the detector can fail.
 */
import * as fs from 'fs';
import * as path from 'path';
import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const ROUTE = 'src/app/api/t/[tenantSlug]/cadastre/parcels/route.ts';
const DTO = 'src/lib/dto/cadastre-overlay.dto.ts';
const CLIENT = 'src/components/ui/map/MapCanvas.tsx';

function read(rel: string): string {
    const abs = path.join(ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    // Nobody can read a docblock, and these files argue about their own
    // states at length — matching a flag name in prose would make every
    // assertion here vacuous.
    return blankNonCode(src, { strings: false });
}

/** `jsonResponse(` sites in a source — the only way this route answers. */
function responseSites(src: string): number {
    return (src.match(/jsonResponse\s*\(/g) ?? []).length;
}

/**
 * The status flags the response schema declares, minus the three that are not
 * a REASON an operator needs: `configured` (the client hides the layer),
 * `retryAfterSeconds` (a number, honoured by the retry) and
 * `settlementsOmitted` (a count the capped sentence covers).
 */
const NOT_A_REASON = new Set(['configured', 'retryAfterSeconds', 'settlementsOmitted']);

function declaredFlags(dto: string): string[] {
    const block = dto.slice(
        dto.indexOf('CadastreOverlayStatusSchema'),
        dto.indexOf('CadastreOverlayResponseSchema'),
    );
    const names = [...block.matchAll(/^\s{8}(\w+):\s*z\./gm)].map((m) => m[1]);
    return names.filter((n) => !NOT_A_REASON.has(n));
}

describe('§1 the route answers through ONE helper, which requires a status', () => {
    const src = read(ROUTE);

    it('has exactly one response site, so there is no second way to answer', () => {
        const sites = responseSites(src);
        console.log(`[cadastre-overlay-silence] route response sites: ${sites} (must be 1)`);
        // Not "at least one": the defect was a SECOND path — an `emptyResponse()`
        // helper taking no argument, reached from five places, three of which
        // were failures.
        expect(sites).toBe(1);
    });

    it('that site takes a status argument', () => {
        expect(src).toMatch(/jsonResponse\s*\(\s*body\s*,/);
        expect(src).toMatch(/cadastre:\s*status/);
    });

    it('declares no zero-argument empty-collection helper to reach for', () => {
        // `emptyFeatureCollection()` and `emptyResponse()` were the shape of
        // the defect: an answer you can produce without deciding what it means.
        expect(src).not.toMatch(/function\s+empty\w*\s*\(\s*\)/);
        expect(src).not.toMatch(/emptyFeatureCollection/);
    });

    it('MUTATION: a second, status-less response site is caught', () => {
        const mutated = src.replace(
            /const outcome = await/,
            'if (false) return jsonResponse({ type: "FeatureCollection", features: [] });\n        const outcome = await',
        );
        expect(mutated).not.toBe(src); // the anchor still matches
        expect(responseSites(mutated)).toBe(2);
    });
});

describe('§2 every reason the server can give is read by the client', () => {
    const dto = read(DTO);
    const client = read(CLIENT);
    const flags = declaredFlags(dto);

    it('finds the flags in the response schema', () => {
        console.log(`[cadastre-overlay-silence] reason flags declared: ${flags.length} — ${flags.join(', ')}`);
        // The floor: an extractor that stopped matching would make every
        // assertion below pass over an empty population.
        expect(flags.length).toBeGreaterThanOrEqual(4);
        expect(flags).toContain('unavailable');
        expect(flags).toContain('noCoverage');
    });

    it.each(flags.map((f) => [f]))('%s is read by MapCanvas', (flag) => {
        // A flag the server sets and no surface renders is the silence this
        // whole change exists to end.
        expect(client).toContain(`.${flag}`);
    });

    it('MUTATION: a flag the client never reads is caught', () => {
        const invented = 'parcelsWithheld';
        expect(flags).not.toContain(invented);
        expect(client).not.toContain(`.${invented}`);
        // Which is what the per-flag assertion above would report, had the
        // schema declared it.
        const mutatedDto = dto.replace(
            /^(\s{8})capped:/m,
            `$1${invented}: z.boolean(),\n$1capped:`,
        );
        expect(mutatedDto).not.toBe(dto);
        expect(declaredFlags(mutatedDto)).toContain(invented);
    });

    it('MUTATION: blanking comments is load-bearing — the flags are named in prose', () => {
        // Every flag is discussed in a docblock in both files, so a detector
        // reading raw source would find each one whether or not any code reads
        // it. Measured rather than asserted: the raw client source mentions a
        // name the blanked one does not.
        const raw = fs.readFileSync(path.join(ROOT, CLIENT), 'utf8');
        expect(raw).toContain('noCoverage');
        const rawMentions = (raw.match(/noCoverage/g) ?? []).length;
        const codeMentions = (client.match(/noCoverage/g) ?? []).length;
        expect(rawMentions).toBeGreaterThan(codeMentions);
    });
});
