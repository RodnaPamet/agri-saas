/**
 * The pdfkit hold must expire LOUDLY when either premise stops holding — #3407.
 *
 * ## What is held, and why the usual instrument cannot lift it
 *
 * `.github/dependabot.yml` ignores pdfkit's minor and major bumps.
 * `pdfkit@0.21` requires `fontkit@^3`, which is `"type": "module"`, and three
 * suites then fail to LOAD rather than to assert — `Tests: 0 total` in
 * `pdf-pagination`, `farm-share-card-pdf` and `derived-scouting-rows`.
 *
 * `ESM_TRANSFORM_ALLOW_LIST` in `jest.config.js` is what fixed this class
 * twice (`web-push`, `sanitize-html`) and it cannot fix this one. Adding the
 * whole ten-package closure walks the error forward one file at a time until
 * it reaches `unicode-properties/binaryTrie.node.js`:
 *
 *     return readFileSync(new URL('./data.trie', import.meta.url));
 *
 * `import.meta.url` has no CommonJS form. An allow-list entry tells ts-jest to
 * transform a file; it cannot invent a meaning for `import.meta` under
 * `require`. So the hold is a property of the toolchain, not a preference.
 *
 * ## Why a test and not a review date
 *
 * An ignore entry is a safety argument, and a safety argument expires
 * SILENTLY. `dependabot.yml` says so about itself:
 *
 *     "A date that arrives before its question can be answered is a date that
 *      gets bumped, and a bumped date teaches the list is soft."
 *
 * So the two premises are CHECKED. Both are repo-local and offline — no
 * registry call, nothing that can flake in CI:
 *
 *   1. the Node engine still excludes >=24.9, the release where jest can
 *      `require` an ES module (`jest-runtime`'s own error message names it);
 *   2. no jest project treats ESM natively, i.e. nobody has built the
 *      `extensionsToTreatAsEsm` project that #3407 lists as option 1.
 *
 * Either one changing makes the hold worth re-measuring, so this test is
 * designed to go red on GOOD news. That is deliberate, and it is the same
 * shape as `otel-hold-expires-loudly` next door: the alternative is a hold
 * nobody revisits.
 *
 * It deliberately does NOT assert that pdfkit 0.21 is still unloadable. That
 * would mean installing a version this repo pins away from, which is a
 * network-dependent measurement in a guard; the two premises above are the
 * conditions under which the measurement would change answer.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');

/** The Node release where jest supports `require` of an ES module. */
const REQUIRE_ESM_NODE = { major: 24, minor: 9 };

/** The upper bound of `engines.node`, as (major, minor). */
function engineUpperBound(): { major: number; minor: number } | null {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const range: unknown = pkg?.engines?.node;
    if (typeof range !== 'string') return null;
    // Only the `<` / `<=` bound matters. Parsed rather than passed to
    // `semver`, which is not a declared dependency here — reaching for a
    // transitive one is how a guard starts depending on somebody else's
    // install tree.
    const m = /<=?\s*(\d+)\.(\d+)/.exec(range);
    return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

describe('the pdfkit hold expires loudly (#3407)', () => {
    const dependabot = readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8');
    const jestConfig = readFileSync(join(ROOT, 'jest.config.js'), 'utf8');

    it('the hold is actually in place — a control on everything below', () => {
        // Without this the expiry assertions would pass over a hold that had
        // already been deleted, which reads exactly like a hold still working.
        expect(dependabot).toMatch(/dependency-name:\s*"pdfkit"/);
        expect(dependabot).toMatch(/version-update:semver-minor/);
        // And the reason has to travel with it: an ignore entry whose argument
        // has been edited away is the thing this file exists to prevent.
        expect(dependabot).toMatch(/import\.meta\.url/);
        expect(dependabot).toMatch(/#3407/);
    });

    it('patch releases on 0.20.x are NOT held', () => {
        // The entry must stay narrow. Holding patches too would park a
        // security fix behind an ESM argument that has nothing to do with it.
        const entry = dependabot.slice(dependabot.indexOf('dependency-name: "pdfkit"'));
        const updateTypes = entry.slice(0, entry.indexOf(']') + 1);
        expect(updateTypes).not.toMatch(/version-update:semver-patch/);
    });

    it('the Node engine still excludes the release where jest can require ESM', () => {
        const bound = engineUpperBound();
        // A range with no upper bound is itself the news: it admits 24.9.
        expect(bound).not.toBeNull();
        const admitsRequireEsm =
            bound!.major > REQUIRE_ESM_NODE.major
            || (bound!.major === REQUIRE_ESM_NODE.major && bound!.minor > REQUIRE_ESM_NODE.minor);
        expect({
            engineUpperBound: `${bound!.major}.${bound!.minor}`,
            admitsRequireEsm,
            whatToDo: admitsRequireEsm
                ? 'RE-MEASURE pdfkit 0.21: jest may now require ESM, so the hold in '
                  + 'dependabot.yml and this guard may both be deletable (#3407 option 3).'
                : 'nothing — the hold still rests on this premise',
        }).toEqual({
            engineUpperBound: `${bound!.major}.${bound!.minor}`,
            admitsRequireEsm: false,
            whatToDo: 'nothing — the hold still rests on this premise',
        });
    });

    it('no jest project treats ESM natively yet', () => {
        // #3407 option 1: an ESM-capable project would let the three PDF
        // suites load real ESM, which is the other way this hold lifts.
        expect({
            esmProject: jestConfig.includes('extensionsToTreatAsEsm'),
            whatToDo: jestConfig.includes('extensionsToTreatAsEsm')
                ? 'RE-MEASURE pdfkit 0.21 against the ESM project (#3407 option 1).'
                : 'nothing — the hold still rests on this premise',
        }).toEqual({
            esmProject: false,
            whatToDo: 'nothing — the hold still rests on this premise',
        });
    });

    it('prints what the hold rests on', () => {
        const bound = engineUpperBound();
        console.log(
            `[pdfkit-hold] engines.node upper bound ${bound?.major}.${bound?.minor}`
                + ` (< ${REQUIRE_ESM_NODE.major}.${REQUIRE_ESM_NODE.minor} = jest cannot require ESM)`
                + ` · esm jest project: ${jestConfig.includes('extensionsToTreatAsEsm')}`,
        );
        expect(bound).not.toBeNull();
    });
});
