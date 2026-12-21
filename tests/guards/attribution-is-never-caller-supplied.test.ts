/**
 * WHO DECIDED is never a value the caller chose (#3358).
 *
 * The platform review surfaces record an attribution — `reviewedBy`,
 * `moderatorRef`, `authorRef` — and that record is the evidence a human
 * checked something before a farmer acted on it. A support scheme's review is
 * the only path that makes an AI-extracted ДФЗ date visible to a tenant; a
 * farm-identity verification decides whether a farm's ЕИК is confirmed.
 *
 * Three spellings had grown, two of them caller-chosen:
 *
 *   · the keyed farm-claim routes took `reviewedBy` from the request BODY,
 *     openly, while their session-gated siblings deliberately had no such
 *     field — and said so in a docblock;
 *   · the support-scheme and news-derived-event routes wrote
 *     `x-request-id ?? 'platform-admin'`, which LOOKS server-generated and is
 *     not: `src/middleware.ts` keeps a client-supplied value and generates one
 *     only when absent, so `x-request-id: approved-by-the-ministry` was a
 *     legal attribution.
 *
 * This repo had already stated the rule, in the feature-flag console:
 * "accepting an actor id from the body would put a caller-supplied name in an
 * attribution field, which is worse than an absent one." It was being applied
 * in one console and contradicted in four routes.
 *
 * ## What is graded
 *
 * §1 no attribution field in any REQUEST schema — derived from the schema
 *    directories, so a new one is covered the moment it exists.
 * §2 no source file both reads `x-request-id` and writes an attribution.
 * §3 every keyed route goes through `platformKeyGate`, which hands back the
 *    actor — a route that builds its own gate is one that can discard the
 *    generation again, which is exactly how two of these got here.
 *
 * Each section prints its denominator, and each carries a mutation proof over
 * a crafted source: every real file complies today, so a green run over
 * compliant inputs says nothing about whether the detector can fail.
 */
import * as fs from 'fs';
import * as path from 'path';
import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');

/** The field names that answer "who decided". */
const ATTRIBUTION_FIELDS = ['reviewedBy', 'moderatorRef', 'authorRef', 'decidedBy', 'approvedBy'];

/** `x-request-id` is correlation. Reading it is fine; STORING it is not. */
const CORRELATION_HEADER = /['"]x-request-id['"]/;

function read(rel: string): string {
    // Comments argue about these field names at length — matching prose would
    // make every assertion here vacuous.
    return blankNonCode(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { strings: false });
}

/** A Zod object literal declaring one of the attribution fields. */
function declaresAttributionField(src: string): string[] {
    return ATTRIBUTION_FIELDS.filter((f) => new RegExp(`\\b${f}\\s*:\\s*z\\.`).test(src));
}

/**
 * A write of an attribution field — `reviewedBy: <something>` OR the
 * SHORTHAND `{ reviewedBy }`.
 *
 * The shorthand arm exists because the mutation proof below first used it and
 * the colon-only pattern missed it: `data: { reviewedBy }` is exactly how the
 * offending code would most naturally be re-written, and a detector blind to
 * it would have reported a clean sweep over a file still doing the thing.
 * Measured after widening — the real population stays clean, so this costs no
 * exemption.
 */
function writesAttribution(src: string): boolean {
    return ATTRIBUTION_FIELDS.some((f) =>
        new RegExp(`\\b${f}\\s*(?::\\s|[,}])`).test(src),
    );
}

describe('§1 no request schema accepts an attribution', () => {
    const roots = ['src/app-layer/schemas', 'src/lib/schemas', 'src/app/api'];
    const files = collectSourceFiles({ roots, extensions: ['.ts'] }).map((f) => path.relative(ROOT, f));

    it('collected a population to grade', () => {
        console.log(`[attribution] request-schema files in scope: ${files.length}`);
        // The floor: an extractor that stopped matching would pass over
        // nothing and read as a clean sweep.
        expect(files.length).toBeGreaterThan(200);
    });

    it('finds no attribution field declared in a request schema', () => {
        const offenders: string[] = [];
        for (const rel of files) {
            const declared = declaresAttributionField(read(rel));
            if (declared.length) offenders.push(`${rel} — ${declared.join(', ')}`);
        }
        expect(offenders).toEqual([]);
    });

    it('MUTATION: a body field named for an attribution is caught', () => {
        const crafted = `const Body = z.object({ eik: z.string(), reviewedBy: z.string().max(200) });`;
        expect(declaresAttributionField(crafted)).toEqual(['reviewedBy']);
        // And a body WITHOUT one is not reported, so the detector is not
        // simply always-true.
        expect(declaresAttributionField(`const Body = z.object({ eik: z.string() });`)).toEqual([]);
    });
});

describe('§2 a correlation id is never stored as an attribution', () => {
    /**
     * `src/lib/openapi/` is EXCLUDED: it DESCRIBES the API rather than
     * implementing it, so a path file legitimately names `reviewedBy` in a
     * description and names the `x-request-id` header in another operation's
     * prose. It was the single offender a whole-`src` sweep reported, and
     * keeping it in would mean either a permanent exemption entry or a
     * detector taught to read documentation — neither of which grades a write.
     */
    const files = collectSourceFiles({ roots: ['src'] })
        .map((f) => path.relative(ROOT, f))
        .filter((rel) => !rel.startsWith('src/lib/openapi/'));

    it('collected a population to grade', () => {
        console.log(`[attribution] src files in scope: ${files.length}`);
        expect(files.length).toBeGreaterThan(1000);
    });

    it('finds no file that reads x-request-id AND writes an attribution', () => {
        const offenders = files.filter((rel) => {
            const src = read(rel);
            return CORRELATION_HEADER.test(src) && writesAttribution(src);
        });
        // Not a ban on reading the header — `src/middleware.ts` and every
        // logger may. The pair is what was wrong.
        expect(offenders).toEqual([]);
    });

    it('MUTATION: a file doing both is caught', () => {
        const crafted = `
            const reviewedBy = req.headers.get('x-request-id') ?? 'platform-admin';
            await prisma.supportScheme.update({ data: { reviewedBy } });
        `;
        const blanked = blankNonCode(crafted, { strings: false });
        expect(CORRELATION_HEADER.test(blanked) && writesAttribution(blanked)).toBe(true);
        // A file that only LOGS the header is untouched.
        const logOnly = blankNonCode(
            `logger.info('x', { requestId: req.headers.get('x-request-id') });`,
            { strings: false },
        );
        expect(CORRELATION_HEADER.test(logOnly) && writesAttribution(logOnly)).toBe(false);
    });
});

/** A call — not a mention — of the raw key check. */
const DIRECT_KEY_CALL = /\bverifyPlatformApiKey\s*\(/;

describe('§3 every keyed route gates through the shared helper', () => {
    const apiFiles = collectSourceFiles({ roots: ['src/app/api'], extensions: ['.ts'] })
        .map((f) => path.relative(ROOT, f));
    const keyed = apiFiles.filter((rel) => /verifyPlatformApiKey|platformKeyGate/.test(read(rel)));

    it('collected the keyed routes', () => {
        console.log(`[attribution] platform-key-gated route files: ${keyed.length}`);
        expect(keyed.length).toBeGreaterThan(5);
    });

    it('NO keyed route declares its own gate — all of them are through the shared one', () => {
        // #3423, now closed. The pair-only rule below was the right call while
        // THIRTEEN routes hand-rolled this: a guard reporting eleven harmless
        // files beside the two that mattered is one people skim. With the
        // migration done the stronger rule costs nothing, and it is the rule
        // that actually prevents the next one.
        //
        // There were THREE shapes, not one — `NextResponse | null`,
        // `{ generation } | NextResponse`, and `{ refused } | { generation }`
        // — and only the last kept the generation in a usable form. The first
        // discarded it outright, which is how two routes came to read a
        // reviewer's name out of the request body (#3358).
        const offenders = keyed.filter((rel) => /function\s+platformGate\s*\(/.test(read(rel)));
        expect(offenders).toEqual([]);
    });

    it('NO route calls verifyPlatformApiKey INLINE — the gate is the only door', () => {
        // The named-helper rule above missed the commonest shape: a
        // `try { verifyPlatformApiKey(req) } catch (err) { … }` written
        // straight into the handler, with no `platformGate` function to
        // match. Nine routes carried it while this file reported the count as
        // zero. A direct call is the hand-rolled gate whatever it is wrapped
        // in, so the rule is now about the CALL, not about a function name.
        const offenders = apiFiles.filter((rel) => DIRECT_KEY_CALL.test(read(rel)));
        expect(offenders).toEqual([]);
    });

    it('MUTATION: an inline try/catch around the key check is caught', () => {
        const inline = blankNonCode(
            `export const GET = withApiErrorHandling(async (req: NextRequest) => {
                 try { verifyPlatformApiKey(req); } catch (err) { throw err; }
             });`,
            { strings: false },
        );
        expect(DIRECT_KEY_CALL.test(inline)).toBe(true);
        // The shared gate is not reported, and neither is a COMMENT naming the
        // function — which several route docblocks do.
        const shared = blankNonCode(
            `// \`verifyPlatformApiKey(req)\` is wrapped by the gate.
             const gate = platformKeyGate(req); if (!gate.ok) return gate.response;`,
            { strings: false },
        );
        expect(DIRECT_KEY_CALL.test(shared)).toBe(false);
    });

    it('MUTATION: a 14th hand-rolled gate is caught', () => {
        const crafted = blankNonCode(
            `function platformGate(req: NextRequest): NextResponse | null {
                 try { verifyPlatformApiKey(req); return null; } catch { return null; }
             }`,
            { strings: false },
        );
        expect(/function\s+platformGate\s*\(/.test(crafted)).toBe(true);
        // And a route using the shared gate is NOT reported, so the assertion
        // is about the hand-rolled shape rather than about gating at all.
        const shared = blankNonCode(
            `const gate = platformKeyGate(req); if (!gate.ok) return gate.response;`,
            { strings: false },
        );
        expect(/function\s+platformGate\s*\(/.test(shared)).toBe(false);
    });

    it('a keyed route that WRITES an attribution takes it from the gate', () => {
        // The property is the PAIR, not the presence of a local helper.
        // Kept as the narrower rule even though the section above now bans
        // every hand-rolled gate: the two assertions fail on different
        // mistakes. A route can use `platformKeyGate` and still write an
        // attribution it got from somewhere else, which is the defect #3358
        // was about and which the gate's existence does not prevent.
        const offenders = keyed.filter((rel) => {
            const src = read(rel);
            return writesAttribution(src) && !/platformKeyGate\s*\(/.test(src);
        });
        expect(offenders).toEqual([]);
    });

    it('MUTATION: a keyed route writing an attribution without the gate is caught', () => {
        const crafted = blankNonCode(
            `function platformGate(req: NextRequest) { verifyPlatformApiKey(req); return null; }
             await verifyFarmClaim({ claimId, reviewedBy: parsed.data.reviewedBy });`,
            { strings: false },
        );
        expect(writesAttribution(crafted) && !/platformKeyGate\s*\(/.test(crafted)).toBe(true);
        // A keyed route that writes NO attribution is not reported, however it
        // gates — that is the over-reporting this section was rewritten to
        // avoid.
        const noAttribution = blankNonCode(
            `function platformGate(req: NextRequest) { verifyPlatformApiKey(req); return null; }
             await rotateKeys();`,
            { strings: false },
        );
        expect(writesAttribution(noAttribution)).toBe(false);
    });
});
