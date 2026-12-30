/**
 * No-new-hardcoded-UI-string ratchet (i18n forward-enforcement).
 *
 * Key-PARITY between en.json and bg.json is already enforced
 * (`tests/guardrails/i18n-completeness.test.ts` + `scripts/i18n-diff.mjs`).
 * But parity is blind to the drift that let the catalog fall behind in the
 * first place: a NEW user-facing string that is hard-coded in JSX and never
 * becomes a key at all. Parity stays green while the string bypasses i18n.
 *
 * This ratchet closes that gap — the same shape as the `as any` down-ratchet
 * (`tests/guards/no-explicit-any-ratchet.test.ts`): it counts hard-coded
 * user-facing strings across `src/app` + `src/components` and caps them at
 * the current floor (`CURRENT_BASELINE`). A new hard-coded string pushes the
 * count up and fails CI; every extraction PR that wraps a string in `t()` /
 * `getTranslations()` lowers the count and must lower the baseline in the
 * same diff. A drift sentinel keeps slack from accumulating.
 *
 * Detection is AST-based (not regex) so it sees real JSX text nodes and
 * user-facing string attributes, and does NOT flag `{t('…')}` (a JSX
 * expression, not a string literal). Carve-outs live in `FILE_ALLOWLIST`
 * (each with a reason). Technical noise (all-caps enums, HTML entities,
 * className/id/href/etc. attributes) is excluded by construction.
 *
 * To LOWER the baseline after an extraction sweep: run this test, read the
 * reported actual count, set `CURRENT_BASELINE` to it (never higher).
 */
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

// `src/lib` joined the roots in #2858. The gap it closes is recorded in this
// file's own docblock and had been open long enough to collect an occupant:
// the dashboard's first-run card rendered six hardcoded ENGLISH strings
// straight out of `src/lib/onboarding-steps.ts` — the first thing a new farm
// sees, in a product where four in five users carry `uiLanguage: 'bg'`. The
// docblock named the precedent (`src/lib/celebrations.ts`), that one instance
// was cleaned up, and the GAP was left open, so a documented escape hatch with
// its only known occupant removed read as closed.
const ROOTS = ['src/app', 'src/components', 'src/lib'].map((d) => path.resolve(__dirname, '../../', d));

/**
 * Files that legitimately hard-code copy because next-intl is unavailable
 * or inappropriate there. Each entry carries a reason; a new entry needs one.
 */
// THE EXCLUSIONS BELOW ARE OF DIFFERENT KINDS, and a reader working out why
// the baseline is 407 will want to know which is which:
//
//   ENGLISH BY CONVENTION — `openapi`, `dto`, `scim`. These strings ARE copy,
//   read by a developer rather than a farmer, and a translation would be
//   wrong for its audience rather than absent.
//
//   NOT LANGUAGE AT ALL — `weed-options.ts`. A Latin binomial is an
//   IDENTIFIER that happens to be spelled in letters. It has no translation
//   in the way a sentence does, which is a different claim from "we have
//   chosen not to translate it".
//
// Anything added here should say which kind it is.
const FILE_ALLOWLIST: { pattern: RegExp; reason: string }[] = [
    {
        pattern: /^src\/lib\/openapi\//,
        reason:
            'The OpenAPI document. Its `description:` fields are API '
            + 'DOCUMENTATION read by SDK authors and by the contract tests, not '
            + 'UI copy — the spec is English by convention and translating it '
            + 'would make `openapi-breaking-change` compare two languages. '
            + 'Measured when `src/lib` joined the roots (#2858): 1,086 '
            + 'config-property hits in `src/lib`, of which this subtree is the '
            + 'overwhelming majority.',
    },
    {
        pattern: /^src\/lib\/dto\//,
        reason:
            'DTO schema metadata — `description:` on a zod/openapi field, which '
            + 'describes a WIRE FORMAT to a developer. Same axis as the spec '
            + 'above: a translated schema description would be wrong, not '
            + 'localised.',
    },
    {
        pattern: /^src\/lib\/schemas\/index\.ts$/,
        reason:
            'ENGLISH BY CONVENTION, and the gap the two entries above left '
            + '(#3080). This module\'s own header says what it is: "these '
            + 'schemas are also the single source of truth for the generated '
            + 'OpenAPI spec", and every hit in it is a `description:` passed to '
            + '`.openapi(...)` — request-body component metadata on the same '
            + 'axis as `src/lib/dto/`, read by SDK authors and by the contract '
            + 'tests. Translating it would make `openapi-breaking-change` '
            + 'compare two languages, which is the reason given for the spec '
            + 'subtree one entry up.\n'
            + 'MEASURED rather than assumed, because a whole-file exclusion is '
            + 'a blind spot if it is wrong: all 62 hits in this file are '
            + '`description:` and NONE is a `label:` or `placeholder:`. That is '
            + 'also why the pattern names `index.ts` rather than the directory '
            + '— `url.ts`, `timestamp.ts` and `farm-limits.ts` sit beside it '
            + 'and are not covered, so a future UI string in one of them still '
            + 'fails here.',
    },
    {
        pattern: /^src\/lib\/scim\//,
        reason:
            'SCIM type definitions. The protocol fixes these names and an IdP '
            + 'reads them; they are not shown to a farmer at all.',
    },
    {
        pattern: /^src\/lib\/knowledge\/soil-guide\.ts$/,
        reason:
            'BILINGUAL BY CONSTRUCTION, plus CITATIONS — a third kind. The «Почва» '
            + 'guide is long-form knowledge content, not chrome: every topic string '
            + 'is a `{ bg, en }` pair beside its other language, and '
            + '`tests/unit/soil-guide.test.ts` holds the pairing (same topics, same '
            + 'number of points, Cyrillic in every `bg` point). What this scan '
            + 'counts there is the `title:` of each SOURCE document — the '
            + 'document\'s own Bulgarian title, shown verbatim in both languages '
            + 'because it is the name a farmer searches for, not a sentence to '
            + 'translate. Routing either through next-intl would split one '
            + 'citation or one topic across two catalogues and a module.',
    },
    {
        pattern: /^src\/lib\/regulatory\/bg-land-rules\.ts$/,
        reason:
            'CITATIONS — the soil guide\'s kind, without the bilingual half. Every '
            + 'hit is the `title:` of a source in `LEGAL_SOURCES`: the official '
            + 'Bulgarian name of a ministerial order («Заповед № РД 09-786/20.07.2023 '
            + 'г. …»), quoted verbatim because it is how a farmer or an inspector '
            + 'finds the order. A translation would cite a document that does not '
            + 'exist. The file holds no other copy — any sentence a compliance card '
            + 'shows belongs in `messages/`, and would fail here (#3522).',
    },
    {
        pattern: /^src\/lib\/agro\/sector-statistics\/survey\.ts$/,
        reason:
            'CITATIONS — the land rules\' kind. Every hit is the `title:` of the МЗХ '
            + 'publication a number comes from («Аграрен доклад 2026»), named as the '
            + 'ministry names it so that a farmer can find it. The assistant reads '
            + 'the file and answers in the person\'s language; no screen shows it.',
    },
    {
        pattern: /^src\/lib\/assistant\/actions\/areas\//,
        reason:
            'WHAT A FARMER CALLS A THING — the fourth kind. Every hit is the `title:` '
            + 'of an entry in the action list: the Bulgarian name of an action, beside '
            + 'the Bulgarian `words` a farmer would say for it, both there to be '
            + 'matched against what he asks. No component renders them. The button '
            + 'itself still takes its text from `messages/`, so nothing on a screen '
            + 'escapes the catalogue through this folder. If a screen ever shows these '
            + 'titles, the English one has to come first and this entry is what to '
            + 'look at again. Only `areas/`: the files beside it hold no copy.',
    },
    {
        pattern: /^src\/lib\/assistant\/screens\.ts$/,
        reason:
            'The same names as the entry above, for the screens nobody ACTS on '
            + '(«Абонамент», «Функции»), which is why the action list has no title '
            + 'for them (#3897). They go into the assistant\'s answer, which is '
            + 'Bulgarian whatever the interface language is, and never into a page '
            + 'of the site. Every hit in the file is such a `title:`; if the '
            + 'assistant ever answers in a second language, both entries go '
            + 'through the catalogue together.',
    },
    {
        pattern: /^src\/lib\/agriculture\/weed-options\.ts$/,
        reason:
            'NOT LANGUAGE — these are IDENTIFIERS. `Sorghum halepense`, '
            + '`Echinochloa crus-galli`: a Latin binomial is the REGULATED '
            + 'identifier for a species, and it is the identifier printed on a '
            + 'PPP label, which is the document an operator holds while reading '
            + 'this list. So the two available "translations" are both wrong in '
            + 'different ways — the identical string, which '
            + '`i18n-completeness`\'s untranslated check then flags as '
            + 'untranslated copy, or a colloquial Bulgarian name that no longer '
            + 'matches the label and therefore no longer identifies what the '
            + 'operator is about to spray. That is a different kind of '
            + 'exclusion from the three above: those are copy we keep in '
            + 'English for a developer audience. THE STRING IS NOT COPY. Which '
            + 'is the sentence to read before adding a Bulgarian value here — '
            + 'doing so would make things worse rather than better, in one of '
            + 'the two ways above. The COMMON names shown beside them ARE copy '
            + 'and are not in this file.',
    },
    { pattern: /(^|\/)error\.tsx$/, reason: 'React error boundary — renders below the intl provider; must not depend on it' },
    { pattern: /(^|\/)global-error\.tsx$/, reason: 'Root error boundary — replaces the whole tree incl. the intl provider' },
    { pattern: /(^|\/)not-found\.tsx$/, reason: 'Next not-found boundary — may render outside the locale segment' },
    {
        pattern: /(^|\/)diagnostics\/offline\/page\.tsx$/,
        reason:
            'Engineering instrument for issue #648, not product UI. Every label is an API ' +
            'identifier the operator must be able to match against the code and against the ' +
            'issue — PAGE_CACHE, navigator.storage.persisted(), quota, usage, scope. Its output ' +
            'is pasted verbatim into an English GitHub issue, so translating the identifiers ' +
            'would make the artefact HARDER to read, not easier. Reachable by URL only and ' +
            'linked from no navigation, so no farmer meets it.',
    },
];

/** JSX attributes whose STRING value is shown to the user (so a literal is a
 *  missed translation). Deliberately narrow — className/id/href/type/role/
 *  name/key/data-* are structural, not copy, and are never flagged. */
const USER_FACING_PROPS = new Set([
    'title', 'placeholder', 'aria-label', 'alt', 'label', 'tooltip',
    'confirmLabel', 'cancelLabel', 'searchPlaceholder', 'emptyMessage',
    'heading', 'subtitle', 'description',
]);

/** Current floor for JSX copy. Can only go DOWN as strings are extracted
 *  to the catalog — every extraction PR lowers this in the same diff.
 *
 *  Lowered 17 -> 13 in P2.6. NOT because that item extracted four strings:
 *  it extracted none from this class, and the floor had carried four
 *  slack since the 2026-08-10 measurement (the drift sentinel below
 *  tolerates +15, so 17 against a live 13 was passing). 13 is what this
 *  branch MEASURES — read off the failure message with the floor forced
 *  to 0, not projected.
 *
 *  Worth recording for the next extraction PR: the P2.6 strands that DID
 *  move copy into `messages/` — the celebration registry — moved it out of
 *  `src/lib/celebrations.ts`, and this scan covers `src/app` +
 *  `src/components` only. So "moved a string into the catalogue" and
 *  "lowered this number" are independent, and a lib-level literal is
 *  invisible here. */
const CURRENT_BASELINE = 11;

/**
 * Separate floor for the `.ts` CONFIG-PROPERTY class (2026-07-25).
 *
 * The scan originally covered `.tsx` only, which is precisely why the
 * contracts modal shipped English dropdowns to Bulgarian users: its
 * labels came from a `.ts` filter-def module. Widening the walk to `.ts`
 * immediately surfaced ~380 pre-existing offenders across admin pages,
 * widget dispatchers and other config modules — real i18n debt, none of
 * it introduced here.
 *
 * Rather than pretend that debt away with one inflated number, the two
 * classes ratchet SEPARATELY: the JSX floor stays where it was, and this
 * one locks the config-prop count so it can only fall. Same reasoning
 * the repo applies to `as any` — a large existing debt makes a hard
 * error infeasible, so the ratchet is the enforcement.
 */
// Lowered 380 → 340 by the risk-quantification uproot: the deleted risk
// pages, filter-defs, org widget config and permission modules carried
// 40 of the counted hard-coded config-prop strings. The drift sentinel
// below forbids leaving slack, so this tracks reality, not headroom.
//
// Lowered 238 → 218 in GRC teardown phase 2 (T4). The six GRC permission
// domains left SCOPE_GROUPS in admin/api-keys, taking their hard-coded
// `label:` strings ('Practices', 'Policies', 'Vendors', 'Tests',
// 'Frameworks', 'Audits') with them. MEASURED from the drift sentinel's
// own arithmetic — it asserts BASELINE <= count + 15 and reported 233 as
// the ceiling, so the live count is 218 — not estimated.
// 201 → 407 when `src/lib` joined ROOTS (#2858). This is a POPULATION
// change, not slack: the scan now reads 54 more files, and 206 of the hits it
// counts were always there and always invisible. The number is taken from the
// FAILURE MESSAGE with the floor forced to 0, which is what this file's
// docblock demands and what a prior re-floor here got wrong — it projected a
// figure that carried four slack and passed against a live 13.
//
// Raising this line is otherwise forbidden, and the distinction is the one the
// coverage gate draws when `bullmq-real-api` entered its denominator: a
// re-floor after the POPULATION moved is a different act from a re-floor that
// admits new debt. Nothing in `src/app` or `src/components` changed here.
// 407 → 350 (#3080): `src/lib/schemas/index.ts` joined FILE_ALLOWLIST above,
// which removes 62 openapi `description:` hits from the population. This is a
// POPULATION change, not an extraction — nothing was translated. Re-measured
// from the scan, not subtracted from the old number.
// 350 → 308 → 262 (#3470): «Процеси» was retired in two phases, and both took
// files out of the scan — phase 1 the page tree and components, phase 2 the
// automation schemas, the two OpenAPI path modules and the suggestions rail.
// A deletion is the same KIND of move as the two above (the population
// shrank; nothing was translated) and it is the direction this line is
// allowed to go. Taken from the failure message with the baseline forced to
// 0, which is what this file's docblock demands — the drift check asserts
// BASELINE <= count + 15, so a projected figure can carry slack and pass.
//
// 262 → 235 with #3855: the task form, the machine forms and the farm-task
// types took their option names from the catalogues.
//
// 235 → 215: the first-login tour took its texts from the catalogues.
//
// 215 → 198 (#3879): the API-key scopes and expiries and the security
// policies lost their English literals. Read from the scan with the floor at 0.
const CONFIG_PROP_BASELINE = 198;

/**
 * A string counts as user-facing copy if — after stripping HTML entities — it
 * has a real word and is not an ALL-CAPS enum/acronym (SOC, ALE, WYSIWYG,
 * БАБХ) or a lone symbol. Same test for JSX text + attributes.
 *
 * ## Cyrillic counts as a real word (#1709)
 *
 * This asked for ≥2 **latin** letters, which was right for the migration it
 * was built for — finding untranslated ENGLISH across 5413 keys. But the
 * product ships in Bulgarian, so the easiest way to add untranslated copy was
 * to type it in Cyrillic: it reaches a farmer, it is outside the catalogue,
 * and every i18n signal stays green. `missing`/`orphan`/`drift`/
 * `untranslated` are en-vs-bg key parity, so a string that never became a key
 * is invisible to them; `i18n-dead-keys` reports keys nothing reaches, and a
 * literal has no key to be dead; `i18n-bulgarian-cyrillic` checks that bg
 * VALUES are Cyrillic, which is the opposite direction.
 *
 * The farm-profile page was the evidence: a heading, a regulation-citing
 * paragraph and five status messages, all hardcoded Bulgarian, while CI
 * printed `missing=0 orphan=0 drift=0 untranslated=0`.
 *
 * The ALL-CAPS carve-out is mirrored rather than reused. `БОРСА` is a
 * wordmark and `БАБХ`, `ЕИК`, `ЕГН`, `УРН`, `ИСАК`, `ДФЗ` are institutional
 * acronyms that appear inside legitimately-catalogued values; treating them as
 * copy would make the guard cry wolf on the very strings it protects. Uppercase
 * Cyrillic is U+0400–U+042F, lowercase U+0430–U+044F, so the two cases are
 * separable — unlike a naive `toUpperCase()` comparison.
 *
 * Deliberately NOT widened: a Cyrillic string in a non-copy position. The
 * positions are unchanged — JSX text, `USER_FACING_PROPS` attributes, and
 * config props — which is what keeps `rentUnit: 'лв/дка'` out of scope. That
 * is a persisted `ParcelLease` value normalised by `canonicalRentUnit()`, and
 * "translating" it would corrupt the write path rather than localise anything.
 */
function isUserFacingCopy(raw: string): boolean {
    const decoded = raw.replace(/&#?[a-zA-Z0-9]+;/g, '').trim();
    // A real word in either script.
    if (!/[A-Za-z]{2,}|[\u0400-\u04FF]{2,}/.test(decoded)) return false;
    if (/^[A-Z0-9 ./&()-]+$/.test(decoded)) return false; // all-caps enum/acronym/label
    if (/^[\u0400-\u042F0-9 ./&()-]+$/.test(decoded)) return false; // ditto, Cyrillic
    return true;
}

function walk(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (/node_modules|\.next|__tests__/.test(entry.name)) continue;
            walk(full, out);
        } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec|stories)\.tsx?$/.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
}

interface Hit {
    file: string;
    kind: 'jsx-text' | 'attr' | 'config-prop';
    sample: string;
}

/**
 * Count hard-coded user-facing strings in one source file via the TS AST.
 *
 * `.tsx` files are scanned for JSX text + user-facing JSX attributes.
 *
 * `.ts` files are scanned for user-facing OBJECT PROPERTIES — `label:`,
 * `description:`, `placeholder:` and friends in a config module. This
 * is not a theoretical class: the contracts filter-def module exported
 * `CONTRACT_STATUS_LABELS = { DRAFT: 'Draft', … }` and the create/edit
 * modal rendered it verbatim, so a Bulgarian user saw translated badges
 * and chips and then an English dropdown. The scan skipped it purely
 * because the file ends in `.ts`.
 *
 * Deliberately narrow: only the SAME `USER_FACING_PROPS` names already
 * used for JSX attributes, plus `*_LABELS`-shaped maps. Every other
 * string in a `.ts` file (error messages, log lines, query keys, enum
 * members) is out of scope — flagging those would drown the signal.
 */
function scanSource(file: string, source: string): Hit[] {
    const hits: Hit[] = [];
    const isTsx = /\.tsx$/.test(file);
    const sf = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        isTsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node: ts.Node): void => {
        // ── .ts config modules: user-facing object properties ──
        if (
            ts.isPropertyAssignment(node) &&
            ts.isStringLiteral(node.initializer) &&
            isUserFacingCopy(node.initializer.text)
        ) {
            const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
                ? node.name.text
                : '';
            if (USER_FACING_PROPS.has(name)) {
                hits.push({
                    file,
                    kind: 'config-prop',
                    sample: `${name}: "${node.initializer.text.slice(0, 40)}"`,
                });
            }
        }
        if (ts.isJsxText(node)) {
            const text = node.text.trim();
            if (text && isUserFacingCopy(text)) {
                hits.push({ file, kind: 'jsx-text', sample: text.slice(0, 50) });
            }
        } else if (ts.isJsxAttribute(node) && node.name && USER_FACING_PROPS.has(node.name.getText(sf))) {
            const init = node.initializer;
            // A string LITERAL is a hard-coded value; `{t('…')}` is a
            // JsxExpression and correctly ignored.
            if (init && ts.isStringLiteral(init) && isUserFacingCopy(init.text)) {
                hits.push({ file, kind: 'attr', sample: `${node.name.getText(sf)}="${init.text.slice(0, 40)}"` });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return hits;
}

function scanAll(): Hit[] {
    const hits: Hit[] = [];
    for (const root of ROOTS) {
        for (const file of walk(root)) {
            const rel = path.relative(path.resolve(__dirname, '../../'), file);
            if (FILE_ALLOWLIST.some((a) => a.pattern.test(rel))) continue;
            hits.push(...scanSource(rel, fs.readFileSync(file, 'utf-8')));
        }
    }
    return hits;
}

describe('no-new-hardcoded-UI-string ratchet', () => {
    const allHits = scanAll();
    const hits = allHits.filter((h) => h.kind !== 'config-prop');
    const configHits = allHits.filter((h) => h.kind === 'config-prop');

    it(`hard-coded user-facing strings stay ≤ ${CURRENT_BASELINE}`, () => {
        if (hits.length > CURRENT_BASELINE) {
            const sample = hits.slice(0, 25).map((h) => `  ${h.file} [${h.kind}]  ${h.sample}`).join('\n');
            throw new Error(
                `Hard-coded UI strings rose to ${hits.length} (baseline ${CURRENT_BASELINE}).\n` +
                    `A new user-facing string was added without going through next-intl.\n` +
                    `Wrap it with useTranslations()/getTranslations() and add the key to BOTH ` +
                    `messages/en.json AND messages/bg.json in the same PR.\n` +
                    `If it is genuinely not copy (a code token, a symbol) the detector should ` +
                    `already skip it — otherwise add a carve-out with a reason.\n\nFirst offenders:\n${sample}`,
            );
        }
        expect(hits.length).toBeLessThanOrEqual(CURRENT_BASELINE);
    });

    // Drift sentinel: the baseline must track the real count, so slack can't
    // silently accumulate. If an extraction sweep dropped the real count well
    // below the baseline, this nudges you to lower it in the same PR.
    it('baseline tracks the real count (no accumulated slack)', () => {
        expect(CURRENT_BASELINE).toBeLessThanOrEqual(hits.length + 15);
    });

    // ── .ts config-property class ──
    it(`hard-coded user-facing config properties stay ≤ ${CONFIG_PROP_BASELINE}`, () => {
        if (configHits.length > CONFIG_PROP_BASELINE) {
            const sample = configHits
                .slice(0, 25)
                .map((h) => `  ${h.file}  ${h.sample}`)
                .join('\n');
            throw new Error(
                `Hard-coded config-property copy rose to ${configHits.length} ` +
                    `(baseline ${CONFIG_PROP_BASELINE}).\n` +
                    `A user-facing \`label:\` / \`description:\` / \`placeholder:\` was ` +
                    `added to a config module without going through next-intl. ` +
                    `Resolve it through a translator at render time (see ` +
                    `grain/contracts/filter-defs.ts::buildContractFilters) and add the ` +
                    `key to BOTH messages/en.json AND messages/bg.json.\n\n` +
                    `First offenders:\n${sample}`,
            );
        }
        expect(configHits.length).toBeLessThanOrEqual(CONFIG_PROP_BASELINE);
    });

    it('config-prop baseline tracks the real count (no accumulated slack)', () => {
        expect(CONFIG_PROP_BASELINE).toBeLessThanOrEqual(configHits.length + 15);
    });
});

// ─── Self-test: prove the detector actually fires ──────────────────────────
describe('hardcoded-string detector self-test', () => {
    it('flags raw JSX text', () => {
        const hits = scanSource('x.tsx', 'export const A = () => <div>Save changes</div>;');
        expect(hits.some((h) => h.kind === 'jsx-text')).toBe(true);
    });

    it('flags a user-facing string attribute', () => {
        const hits = scanSource('x.tsx', 'export const A = () => <input placeholder="Search offers" />;');
        expect(hits.some((h) => h.kind === 'attr')).toBe(true);
    });

    it('does NOT flag a t() call', () => {
        const hits = scanSource('x.tsx', "export const A = () => <div>{t('save')}</div>;");
        expect(hits).toHaveLength(0);
    });

    it('does NOT flag a t() attribute value', () => {
        const hits = scanSource('x.tsx', "export const A = () => <input placeholder={t('search')} />;");
        expect(hits).toHaveLength(0);
    });

    it('flags hardcoded BULGARIAN JSX text (#1709)', () => {
        // The language the app ships in. Before #1709 the predicate required
        // ≥2 LATIN letters, so this was the one way to add untranslated copy
        // that every i18n signal reported as clean.
        const hits = scanSource('x.tsx', 'export const A = () => <div>Запази промените</div>;');
        expect(hits.some((h) => h.kind === 'jsx-text')).toBe(true);
    });

    it('flags a hardcoded Bulgarian label attribute', () => {
        const hits = scanSource(
            'x.tsx',
            'export const A = () => <FormField label="Агроном — име (чл. 84 ал. 1)" />;',
        );
        expect(hits.some((h) => h.kind === 'attr')).toBe(true);
    });

    it('does NOT flag an ALL-CAPS Cyrillic acronym or wordmark', () => {
        // `БАБХ`, `ЕИК`, `ЕГН`, `УРН`, `ИСАК`, `ДФЗ` appear inside
        // legitimately-catalogued values, and `БОРСА` is a wordmark. Flagging
        // them would make the guard cry wolf on the strings it protects.
        // Mirrors the latin carve-out rather than reusing it, because
        // uppercase Cyrillic is a different range (U+0400–U+042F).
        expect(scanSource('x.tsx', 'export const A = () => <span>БОРСА</span>;')).toHaveLength(0);
        expect(scanSource('x.tsx', 'export const A = () => <span>ЕИК</span>;')).toHaveLength(0);
        expect(scanSource('x.tsx', 'export const A = () => <abbr title="БАБХ">x</abbr>;')).toHaveLength(0);
    });

    it('still flags a MIXED-case Cyrillic string — the carve-out is not a bypass', () => {
        // The carve-out above would be a hole if it matched anything with a
        // Cyrillic capital in it. `Агроном` has lowercase letters, so it is
        // copy; `ЕИК` does not, so it is a token.
        expect(scanSource('x.tsx', 'export const A = () => <span>Агроном</span>;').length)
            .toBeGreaterThan(0);
    });

    it('does NOT flag a Cyrillic string in a non-copy position', () => {
        // `rentUnit: 'лв/дка'` is a persisted ParcelLease value normalised by
        // canonicalRentUnit(); "translating" it would corrupt the write path.
        // The positions are unchanged by #1709 — only the predicate widened —
        // and this records that the distinction is deliberate.
        expect(scanSource('x.tsx', "export const A = () => <Input value={'лв/дка'} name=\"лв/дка\" />;"))
            .toHaveLength(0);
    });

    it('does NOT flag structural attributes or all-caps enums', () => {
        const structural = scanSource('x.tsx', 'export const A = () => <div className="flex gap-2" data-testid="row">HIGH</div>;');
        expect(structural).toHaveLength(0);
    });
});
