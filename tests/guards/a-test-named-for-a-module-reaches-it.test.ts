/**
 * Guard: a test file NAMED after a `src/` module must reach source somehow —
 * #3374.
 *
 * ## The instance
 *
 * `tests/unit/onboarding-automation.test.ts` was 209 lines, 43 assertions and
 * **zero imports from `src/`**. It declared its own `inferAssetType`, its own
 * `ASSET_TYPE_KEYWORDS` map and its own 15-entry `STARTER_RISKS` catalogue, and
 * asserted those — including a case named "total catalog has 15 risks", for a
 * `Risk` model the GRC teardown (#547) had deleted. It passed every run since,
 * because what it tested was itself; three of the four exported actions of the
 * module it is named for went with #3373 and nothing reddened. Deleted in
 * `a89fa83ed`.
 *
 * It also consumed a slot in `verify:changed`'s derived population for any
 * change under `src/app-layer/usecases/`, where it read as verification.
 *
 * ## Two obvious detectors do not work, and the measurements are the point
 *
 * Recorded so the next person does not re-derive them:
 *
 * | property | candidates | why it over-reports |
 * |---|---|---|
 * | no import from `@/` or `../src` | 917 | every guard reads source with `readFileSync` BY DESIGN |
 * | …and no literal `src/` path | 63 | 4 of 4 spot-checks false |
 * | declares a name `src/` exports, unimported | 261 → 27 | mock doubles (`const listTasks = jest.fn()`), test clients (`const prisma = …`), and innocuous collisions (`fileNotice` ×5, `LOCALES` ×3) |
 *
 * ## The property that does discriminate
 *
 * **The FILENAME names a `src/` module, and the file reaches source in no way
 * at all.** It works because of what falls out of the population rather than
 * what it catches: a guard is named for a PROPERTY (`token-contrast-wcag`,
 * `pages-are-reachable`), never for a module, so the 917 false positives above
 * are excluded by construction instead of by an exemption list.
 *
 * Measured on this tree: **437 test files are named after a `src/` module, and
 * 0 of them reach source in no way.** A ratchet holding zero at zero.
 *
 * ## Why that zero is not an empty window
 *
 * `an-empty-window-passes-a-negated-assertion`. The zero means something only
 * because the real instance was recovered from `a89fa83ed^` and run through
 * this detector: 209 lines, 43 assertions, 4 own declarations, and **zero**
 * matches for the deliberately generous reach pattern below. Its basename maps
 * to `src/app-layer/usecases/onboarding-automation.ts`, which existed at that
 * commit (it went with #3864), so the join fires and the file is reported.
 *
 * That history cannot be read here — the `test` job checks out at depth 1 — so
 * the control below is a compact fixture of the same shape, and this docblock
 * carries the sha.
 *
 * ## What it deliberately does NOT claim
 *
 * Reaching source is not the same as TESTING it. A file that imports one
 * symbol and asserts about its own fixtures still passes. This catches the
 * whole-file version of the defect, which is the one that cost something;
 * `behavioural-coverage-registry` and the four-tier model in
 * `docs/frontend-assurance-model.md` are the finer instruments.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');

/**
 * Every way a test in this repo legitimately reaches source.
 *
 * Deliberately GENEROUS, and three of these entries exist because #3374's own
 * measurement recorded them as what the narrower detectors missed: a
 * `path.resolve(__dirname, '../../src')` walk (`button-consistency`), an
 * `await import('@/…')` inside a test body (`calendar`), and helper-mediated
 * reads (`readPrismaSchema`, `collectSourceFiles`). Over-matching is the safe
 * direction: a missed mechanism accuses a healthy file, and the population is
 * every test named after a module.
 */
const REACHES_SOURCE = new RegExp(
    [
        String.raw`from\s+['"]@/`,
        String.raw`import\(\s*['"]@/`,
        String.raw`jest\.mock\(\s*['"]@/`,
        String.raw`require\(\s*['"]@/`,
        String.raw`readFileSync`,
        String.raw`\.\./src`,
        String.raw`['"]src/`,
        String.raw`collectSourceFiles`,
        String.raw`readPrismaSchema`,
        String.raw`parseSchemaModels`,
        String.raw`readCatalogue`,
        String.raw`__dirname`,
        String.raw`process\.cwd`,
        String.raw`execFileSync`,
        String.raw`spawnSync`,
    ].join('|'),
);

/** Module basenames under `src/`, without extension. */
function srcModuleBasenames(): Set<string> {
    const files = collectSourceFiles({
        roots: ['src'],
        extensions: ['.ts', '.tsx'],
        skipDirs: ['node_modules', '.next', 'coverage', 'dist'],
        floor: 2000,
    });
    return new Set(files.map((f) => path.basename(f).replace(/\.tsx?$/, '')));
}

interface Named {
    rel: string;
    basename: string;
    reaches: boolean;
}

function testsNamedForAModule(): Named[] {
    const modules = srcModuleBasenames();
    const tests = collectSourceFiles({
        roots: ['tests'],
        extensions: ['.test.ts', '.test.tsx'],
        floor: 1000,
    });
    const out: Named[] = [];
    for (const abs of tests) {
        const basename = path.basename(abs).replace(/\.test\.tsx?$/, '');
        if (!modules.has(basename)) continue;
        // Comments blanked, strings KEPT. Both halves matter: an `@/lib/x`
        // named in a docblock is not an import, and counting it would mark a
        // non-reaching test as reaching — a MISSED offender, which is the
        // quiet direction. Strings must survive because the reach mechanisms
        // ARE string literals (`from '@/…'`, `roots: ['src']`), so blanking
        // them would erase the thing being looked for and accuse every file.
        const src = blankNonCode(fs.readFileSync(abs, 'utf8'));
        out.push({
            rel: path.relative(ROOT, abs),
            basename,
            reaches: REACHES_SOURCE.test(src),
        });
    }
    return out;
}

describe('a test named for a module reaches it (#3374)', () => {
    const named = testsNamedForAModule();

    it('reports the population it covers', () => {
        console.log(
            `[test-names-a-module] ${named.length} test file(s) named after a src/ module; `
                + `${named.filter((n) => !n.reaches).length} reach source in no way`,
        );
        // A floor on the DETECTOR, not on the codebase. Zero named tests and
        // zero offenders read identically, and the basename join is exactly
        // the part that can stop resolving — it matched 435 when written.
        expect(named.length).toBeGreaterThanOrEqual(300);
    });

    it('every one of them reaches source somehow', () => {
        const offenders = named
            .filter((n) => !n.reaches)
            .map((n) => `${n.rel} — named for a src/ module (${n.basename}.ts) it never reaches`);
        expect(offenders).toEqual([]);
    });

    it('CONTROL: the detector reports a file of the shape that was deleted', () => {
        // Modelled on `tests/unit/onboarding-automation.test.ts` at
        // `a89fa83ed^`: its own helper, its own catalogue, assertions over
        // both, and nothing from `src/`. Without this the assertion above is a
        // statement about an empty set.
        const shaped = [
            "describe('inferAssetType', () => {",
            '    const KEYWORDS = { laptop: "HARDWARE", licence: "SOFTWARE" };',
            '    function inferAssetType(name: string): string {',
            '        return KEYWORDS[name] ?? "OTHER";',
            '    }',
            "    it('infers', () => { expect(inferAssetType('laptop')).toBe('HARDWARE'); });",
            '});',
        ].join('\n');
        expect(REACHES_SOURCE.test(shaped)).toBe(false);
    });

    it('CONTROL: each reach mechanism is recognised ON ITS OWN', () => {
        // The load-bearing control. If only the `@/` import arm worked, every
        // file reaching source another way would be accused — and the three
        // arms #3374 recorded as MISSED by the earlier detectors are exactly
        // the ones a careless pattern drops.
        const byMechanism: Record<string, string> = {
            staticImport: "import { x } from '@/lib/x';",
            dynamicImport: "const m = await import('@/lib/x');",
            jestMock: "jest.mock('@/lib/x', () => ({}));",
            relativeWalk: "const ROOT = path.resolve(__dirname, '../../src');",
            literalPath: "const p = 'src/lib/x.ts';",
            fileRead: 'const s = readFileSync(p, "utf8");',
            helperRead: 'const files = collectSourceFiles({ roots: ["src"] });',
            schemaHelper: 'const models = parseSchemaModels();',
            catalogue: "const cat = readCatalogue('bg');",
            subprocess: "execFileSync('npx', ['tsx', 'scripts/x.ts']);",
        };
        const unrecognised = Object.entries(byMechanism)
            .filter(([, code]) => !REACHES_SOURCE.test(code))
            .map(([name]) => name);
        expect(unrecognised).toEqual([]);
    });

    it('CONTROL: a reach named only in a COMMENT does not count', () => {
        // The failure this blanking prevents, in both directions. A docblock
        // naming `@/lib/x` must NOT satisfy the pattern; the same text as a
        // real import must.
        const inAComment = blankNonCode(
            "/** Tests the behaviour of `@/lib/x` and reads src/lib/x.ts. */\nconst a = 1;\n",
        );
        expect(REACHES_SOURCE.test(inAComment)).toBe(false);

        const asAnImport = blankNonCode("import { x } from '@/lib/x';\n");
        expect(REACHES_SOURCE.test(asAnImport)).toBe(true);
    });

    it('CONTROL: guards fall OUT of the population by construction', () => {
        // The reason this property works where "imports nothing" does not.
        // A guard is named for a PROPERTY, so it is never in the population —
        // which is what makes the 917 false positives the naive detector
        // produced disappear without a single exemption entry.
        const modules = srcModuleBasenames();
        const guardish = [
            'token-contrast-wcag',
            'pages-are-reachable',
            'exec-stderr-is-not-relayed',
            'a-test-named-for-a-module-reaches-it',
        ];
        expect(guardish.filter((g) => modules.has(g))).toEqual([]);

        // Measured: the population is tests/unit 346, tests/rendered 52,
        // tests/integration 37, tests/pdf 2 — and ZERO from tests/guards.
        // That zero is the property, not a gap: it is why 917 false positives
        // vanish without a single exemption entry.
        //
        // Asserted as a SPREAD rather than as "no guards", because a guard
        // that did happen to share a module's name SHOULD be covered — the
        // rule is about the name, not the directory. What must not happen is
        // the scan collapsing to one root, which would shrink the population
        // silently while every assertion above still passed.
        const roots = new Set(named.map((n) => n.rel.split('/')[1]));
        console.log(`[test-names-a-module] roots: ${[...roots].sort().join(', ')}`);
        expect(roots.size).toBeGreaterThanOrEqual(3);
        expect(roots.has('guards')).toBe(false);
    });
});
