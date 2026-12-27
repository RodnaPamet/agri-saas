/**
 * Every path that spends AI tokens passes `assertAiSpendAllowed` (#1345).
 *
 * ## Why a DERIVED population and not a list
 *
 * `assertAiBudget` was called from exactly one file — `ai/routing.ts` — which
 * is a real choke point for COMPLETIONS and not one for anything else. Three
 * paths reached a provider without going through routing, and nothing noticed:
 * two embedding paths and, more expensively, `usecases/rag.ts` calling
 * `.complete()` directly with no budget check at all.
 *
 * A guard naming today's three files would say nothing about the fourth. So
 * the population comes from the FILESYSTEM: any file under `src/` that reaches
 * an AI provider must either gate or be recorded as deliberately exempt, and a
 * new bypass fails this test until somebody decides which it is.
 *
 * ## What makes this worth a gate rather than a convention
 *
 * `assertAiBudget` holds every farm to a monthly limit, and a farm that is not
 * verified to a smaller one (OD72). An ungated path is not a cost inefficiency
 * but a way around both.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { collectSourceFiles } from '../helpers/collect-files';
import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = join(__dirname, '..', '..');
const rel = (p: string) => p.slice(ROOT.length + 1).replace(/\\/g, '/');

/**
 * Strip comments BEFORE matching.
 *
 * The first version of this guard did not, and it put `src/env.ts` in the
 * population off a `//` line quoting `getAiProvider().embed()` in prose — and
 * the §4 case meant to catch that used a `/** *\/` block, so it passed while
 * the real form sailed through. Four of the eight files mentioning a provider
 * factory mention it only in a docblock, including two that say they go
 * through routing precisely so a reader does not think they bypass it.
 *
 * A grep hit in a comment usually means the opposite of what it looks like.
 */
function codeOnly(src: string): string {
    return blankNonCode(src)
        .replace(/\s\/\/.*$/gm, '');
}

/**
 * Names a provider factory, OR imports a model SDK directly.
 *
 * The SDK clause is the one the first version missed entirely, and it covers
 * the majority of spending files: five of the ten reach a model through
 * `@anthropic-ai/sdk` rather than through the factory. A matcher built only on
 * the factory sees three paths and calls the population complete.
 */
const USES_FACTORY =
    /\b(getAiProvider|getEmbeddingProvider)\b|from\s+'@anthropic-ai\/sdk'|from\s+'openai'/;
/**
 * …and actually calls something that spends. Separate from the factory match
 * because `provider/index.ts` DEFINES the factories and spends nothing, and a
 * single combined regex forces the inline `getX().method()` spelling — which
 * would miss a file that assigns the provider to a variable first.
 */
const CALLS_MODEL =
    /\.\s*(complete|embed|stream)\s*\(|\.\s*(messages|chat|completions|embeddings)\s*\.\s*create\s*\(/;
/**
 * The gate being CALLED — not merely imported.
 *
 * The first version matched the bare name, which the `import { … }` statement
 * satisfies. So removing `await assertAiSpendAllowed(ctx)` from all three
 * gated files reddened NOTHING: the import line kept the guard green while the
 * call was gone. "Wired is not delivered", inside the guard meant to enforce
 * exactly that.
 *
 * Requiring the open paren fixes it, and import lines are stripped as well so
 * a future `import { assertAiSpendAllowed as g }` cannot reintroduce it.
 */
const GATED = /\b(assertAiSpendAllowed|assertAiBudget|withAiBudget|completeWithRouting)\s*\(/;

/** Drop import statements before asking whether the gate is CALLED. */
function withoutImports(src: string): string {
    return src.replace(/^\s*import\s[\s\S]*?from\s+'[^']+';\s*$/gm, '');
}

const ALL = collectSourceFiles({ roots: ['src'] });

/**
 * Files that reach a provider and are deliberately NOT gated, each with the
 * reason. A "no stale entries" test below removes the cover as soon as the
 * file stops reaching a provider.
 */
const DELIBERATELY_UNGATED: Readonly<Record<string, string>> = {
    // ── The mechanism, not consumers of it ──
    'src/app-layer/ai/provider/index.ts':
        'Defines getAiProvider and getEmbeddingProvider and spends nothing itself; this is the mechanism the gate protects, not a consumer of it.',
    'src/app-layer/ai/provider/claude-provider.ts':
        'A provider IMPLEMENTATION: it is what a gated caller calls, so gating it would charge the budget twice for one request and would gate the router against itself.',
    'src/app-layer/ai/provider/openai-compatible-provider.ts':
        'A provider IMPLEMENTATION, same reasoning as claude-provider — the spend is attributed at the caller, which is where the tenant is known.',
    'src/app-layer/ai/invoice-reader.ts':
        'A provider implementation for the invoice-scan surface (#482): it takes bytes and returns a parsed result, holding no RequestContext and making no budget decision. Its ONE caller, `usecases/invoice-scan.ts`, does both halves — `withAiBudget(ctx, …)` around the call and `recordAiUsage(ctx, …)` inside it, including when the read FAILS, since an unreadable document still spent the tokens. That is the arrangement this exemption asserts rather than assumes, and it is the difference from the pest-vision provider that used to sit beside it, whose caller (`jobs/classify-photo.ts`) gated nothing — see #2596. Both went in the P10.8 follow-ups (owner ruling 2026-12-20).',
    'src/app-layer/ai/file-kind-reader.ts':
        'A provider implementation for a file attached in the conversation (#3898): bytes in, one word and its usage out, holding no RequestContext. Its ONE caller, `usecases/file-kind.ts`, wraps it in `withAiBudget(ctx, …)` and records `recordAiUsage(ctx, …)` inside, whatever was read. §5 below checks that caller.',
    'src/app-layer/ai/delivery-note-reader.ts':
        'A provider implementation for a delivery note (#3899): bytes in, the printed lines and their usage out, holding no RequestContext. Its ONE caller, `usecases/delivery-note.ts`, wraps it in `withAiBudget(ctx, …)` and records `recordAiUsage(ctx, …)` inside, whatever was read. §5 below checks that caller.',
    'src/app-layer/ai/soil-report-reader.ts':
        'A provider implementation for a laboratory\'s soil report (#4012): bytes in, the printed figures and their usage out, holding no RequestContext. Its ONE caller, `usecases/soil-report.ts`, wraps it in `withAiBudget(ctx, …)` and records `recordAiUsage(ctx, …)` inside, whatever was read. §5 below checks that caller.',
    'src/app-layer/ai/photo-hint-reader.ts':
        'A provider implementation for «Предположение на ИИ» (P10.8): takes photo bytes and a locale, returns a parsed hint plus its usage, holding no RequestContext. Its ONE caller, `usecases/photo-hint.ts`, wraps it in `withAiBudget(ctx, …)` — which carries OD11 — and records `recordAiUsage(ctx, …)` after it, parsed or not. §5 below checks that caller.',

};

/**
 * GLOBAL, tenant-less jobs: gated by the PLATFORM budget, not a tenant's.
 *
 * These three talk to the Anthropic Messages API directly and deliberately
 * bypass `ai/routing.ts`. That is correct and must not be "fixed": the router
 * needs a tenant `RequestContext` to resolve budget and model policy, and a
 * global job has none to supply. `assertAiSpendAllowed(ctx)` cannot be called
 * here — there is no ctx, and inventing one would charge an arbitrary tenant
 * for platform work.
 *
 * They used to sit in `DELIBERATELY_UNGATED` with exactly that reasoning, and
 * the entry closed by saying what was still missing: a PLATFORM-level cap, so
 * that their spend had no ceiling of any kind. #1423 built it, and these are no
 * longer exempt — they are gated by a different gate, which is a different
 * claim from ungated and is why this is its own map rather than a looser
 * `GATED` regex.
 *
 * Both calls are required. The assertion alone would cap against a total
 * nothing contributes to, so the cap would never bind; the recording alone
 * would give an operator a number with no lever. A file that does one and not
 * the other is the failure this names.
 */
const PLATFORM_GATED: Readonly<Record<string, string>> = {
    'src/app-layer/ai/field-briefing.ts':
        'GLOBAL fail-safe helper with no tenant RequestContext — the repo template for this pattern. Gated by the platform AI budget (#1423) and records its tokens to the platform ledger.',
    'src/app-layer/ai/news-event-extractor.ts':
        'GLOBAL: MarketNewsItem is a tenant-less table and the daily job that calls this has no ctx. Gated by the platform AI budget (#1423); returns an empty array when refused, as it does on any other failure.',
    'src/app-layer/ai/support-scheme-extractor.ts':
        'GLOBAL subsidy extraction, copied in shape from field-briefing. Gated by the platform AI budget (#1423) rather than a per-tenant one, because a global job has no tenant to charge.',
    // P5.5b (#1596) — the fourth of this family, and the first whose VOLUME is
    // set by the public rather than by a schedule over data we already hold. A
    // notice arrives because somebody filed one on an endpoint that needs no
    // credential, so the platform ceiling is load-bearing here in a way it is
    // not for its three siblings: `PUBLIC_NOTICE_LIMIT` makes a flood slow at
    // 10/min per IP, and slow is not bounded.
    'src/app-layer/ai/notice-scorer.ts':
        'Shadow scoring of DSA notices, person-scoped so no tenant RequestContext exists to assert against — the signed-in path sets no tenant and the anonymous Art 16 path has no user. Gated by the platform AI budget (#1423), same as the three above.',
    // #2664 — reading a supplier promotion leaflet. The fifth of this family,
    // and the first triggered by a PERSON with a file rather than a schedule
    // or the public. `Promotion` is tenant-less (it is the GLOBAL feed curated
    // by platform support), so there is no tenant to charge even though a
    // signed-in operator started it — which is exactly the shape this map is
    // for, and why reaching for `assertAiSpendAllowed(ctx)` here would charge
    // the platform tenant for work done on every farm's behalf.
    //
    // It nearly went in `DELIBERATELY_UNGATED` with `invoice-reader`'s reason
    // — the gate was in its one caller. That entry is defensible because it
    // states the arrangement rather than assuming it, but it is still a claim
    // nothing enforces in a guard whose population is derived from the
    // filesystem precisely so a second caller cannot arrive ungated. Moving
    // both halves beside the call is the stronger answer, so this file does
    // what its four siblings do.
    'src/app-layer/ai/promotion-leaflet-reader.ts':
        'GLOBAL leaflet read for the platform-curated promotions feed (#2664). `Promotion` is tenant-less, so there is no tenant RequestContext to assert against — a signed-in operator starts it, but the work is for every farm. Gated by the platform AI budget and records to the platform ledger, both in this file. Records on an UNUSABLE read (the tokens were spent) and not on a refused one (they were not).',
    // Owner, 2026-11-26 — reading each newly published МЗХ document for the
    // daily discovery email. The sixth of the family: scheduled, bounded per
    // run, and for no tenant.
    //
    // #3308 gave its SUMMARY a second reader — the job stores it and every
    // farm's «Начало» shows it — and that changes nothing here, which is worth
    // stating: the feed READS a stored row and calls no model, so serving it
    // spends nothing, and the one call per document is still the job's,
    // still bounded per run, still charged to the platform. A summary every
    // farm reads has no single tenant to charge, which is this map's premise.
    'src/app-layer/ai/mzh-key-points.ts':
        'GLOBAL read of a public МЗХ document, asked for by a farmer with «Обобщи» (#3457) but written ONCE per document and kept for every farm: the volume is bounded by МЗХ\'s publishing rate, not by taps, and the answer is nobody\'s farm data. Charging the tapping farm\'s budget would bill one farm for a reading every farm then gets free. Gated by the platform AI budget and records to the platform ledger, both in this file; records on an unusable answer (the tokens were spent).',
    'src/app-layer/ai/news-importance.ts':
        'GLOBAL ranking of public news headlines for every farm\'s «Начало» strip (#3473). Run by the twice-daily pull, not by a request: no farm and no tenant RequestContext exists, and the score is written once per article and read by every farm. Bounded by the feeds\' publishing rate (25–40 articles a day) and NEWS_IMPORTANCE_BATCH per call. Gated by the platform AI budget and records to the platform ledger, both in this file; records on an unusable answer (the tokens were spent).',
    'src/app-layer/ai/mzh-document-analyst.ts':
        'GLOBAL read of a public МЗХ document for the platform owner\'s discovery email; since #3308 its one-line summary is also stored and shown to every farm, which reads the stored row and spends nothing. No farm and no tenant RequestContext exists — the job runs for the platform. Gated by the platform AI budget and records to the platform ledger, both in this file; records on an unusable answer (the tokens were spent) and not on a refused call.',
};

/** The platform gate being CALLED, and the ledger write beside it. */
const PLATFORM_ASSERTS = /\bisPlatformAiSpendAllowed\s*\(/;
const PLATFORM_RECORDS = /\brecordPlatformAiUsage\s*\(/;

const SPENDING = ALL.map(rel).filter((p) => {
    const code = codeOnly(readFileSync(join(ROOT, p), 'utf8'));
    return USES_FACTORY.test(code) && CALLS_MODEL.test(code);
});

describe('§1 the population this covers', () => {
    it('prints the denominator, so an empty selection is visible', () => {
        // If the matcher ever stops recognising how a provider is reached —
        // a rename, a wrapper, a destructured import — this drops toward zero
        // and every assertion below passes vacuously. That is the failure this
        // line exists to make loud.
        console.log(
            `[ai-spend] files reaching a provider: ${SPENDING.length}\n  ` +
                SPENDING.join('\n  '),
        );
        expect(SPENDING.length).toBeGreaterThan(0);
    });
});

describe('§2 every spending path is gated, or recorded as not', () => {
    it.each(SPENDING)('%s', (path) => {
        const code = withoutImports(codeOnly(readFileSync(join(ROOT, path), 'utf8')));
        const gated = GATED.test(code);
        const exempt = path in DELIBERATELY_UNGATED;
        const platform = path in PLATFORM_GATED;

        if (platform) {
            // A different gate, not an absent one. Both halves are required —
            // the assertion caps, the recording is what it caps against.
            expect({ path, asserts: PLATFORM_ASSERTS.test(code) }).toEqual({
                path,
                asserts: true,
            });
            expect({ path, records: PLATFORM_RECORDS.test(code) }).toEqual({
                path,
                records: true,
            });
            return;
        }

        if (!gated && !exempt) {
            throw new Error(
                `${path} reaches an AI provider and does not call assertAiSpendAllowed ` +
                    `(nor assertAiBudget / completeWithRouting).\n\n` +
                    `Either gate it, or add an entry to DELIBERATELY_UNGATED in this file ` +
                    `with the reason. An ungated path is not a cost inefficiency: ` +
                    `assertAiBudget holds every farm to its monthly limit, and an unverified ` +
                    `farm to a smaller one, so bypassing it means unbounded spend.`,
            );
        }
        // Not both — an exemption for a file that gates anyway is a stale
        // reason nobody will re-read.
        expect(gated && exempt).toBe(false);
    });
});

describe('§3 the exemption list has no stale entries', () => {
    it.each(Object.keys(DELIBERATELY_UNGATED))('%s still reaches a model', (path) => {
        // Checked against USES_FACTORY rather than SPENDING, because the
        // factory file is exempt precisely BECAUSE it calls nothing — asserting
        // it is in SPENDING is what made the earlier bogus `routing.ts` entry
        // look valid.
        const code = codeOnly(readFileSync(join(ROOT, path), 'utf8'));
        expect(USES_FACTORY.test(code)).toBe(true);
    });

    it.each(Object.keys(PLATFORM_GATED))('%s is platform-gated and still spends', (path) => {
        // The same staleness check, for the same reason: an entry naming a file
        // that no longer reaches a model keeps a path pre-approved for whatever
        // is written there next.
        const code = codeOnly(readFileSync(join(ROOT, path), 'utf8'));
        expect(USES_FACTORY.test(code)).toBe(true);
        // And it must not ALSO be exempt — the two maps are different claims.
        expect(path in DELIBERATELY_UNGATED).toBe(false);
    });

    it('every entry carries a real reason', () => {
        for (const [path, reason] of Object.entries({
            ...DELIBERATELY_UNGATED,
            ...PLATFORM_GATED,
        })) {
            expect(reason.length).toBeGreaterThan(40);
            expect(reason).not.toMatch(/TODO|TBD|FIXME/i);
            expect(path).toBeTruthy();
        }
    });
});

describe('§4 the detector can tell gated from ungated', () => {
    // A guard whose matcher cannot produce a failing input is green for ever,
    // so both directions are driven against synthetic sources rather than
    // trusting the regexes above.
    it('recognises a bypass', () => {
        const bypass = `
            import { getEmbeddingProvider } from '@/app-layer/ai/provider';
            export async function leak(ctx) {
                return getEmbeddingProvider().embed({ texts: ['x'] });
            }`;
        expect(USES_FACTORY.test(bypass) && CALLS_MODEL.test(bypass)).toBe(true);
        expect(GATED.test(bypass)).toBe(false);
    });

    it('recognises a DIRECT SDK path, not only the factory', () => {
        // Five of the ten spending files reach a model this way. A matcher
        // built only on the factory sees three paths and reports the
        // population as complete.
        const sdk = `
            import Anthropic from '@anthropic-ai/sdk';
            const r = await client.messages.create({ model: 'x', messages: [] });`;
        expect(USES_FACTORY.test(sdk)).toBe(true);
        expect(CALLS_MODEL.test(sdk)).toBe(true);
    });

    it('recognises a bypass that assigns the provider to a VARIABLE first', () => {
        // The spelling a single combined regex would miss, and the reason the
        // factory match and the call match are separate.
        const indirect = `
            const p = getEmbeddingProvider();
            const v = await p.embed({ texts: ['x'] });`;
        expect(USES_FACTORY.test(indirect) && CALLS_MODEL.test(indirect)).toBe(true);
    });

    it('an IMPORT of the gate is not a CALL to it', () => {
        // The defect the first version of this guard shipped with: removing
        // the call from all three gated files reddened nothing, because the
        // import line matched. Mutation-proved — this is the assertion that
        // notices.
        const importedNotCalled = `
            import { assertAiSpendAllowed } from '@/app-layer/ai/budget';
            import { getEmbeddingProvider } from '@/app-layer/ai/provider';
            export async function leak(ctx) {
                return getEmbeddingProvider().embed({ texts: ['x'] });
            }`;
        const code = withoutImports(codeOnly(importedNotCalled));
        expect(USES_FACTORY.test(codeOnly(importedNotCalled))).toBe(true);
        expect(GATED.test(code)).toBe(false);
    });

    it('recognises a gated path', () => {
        const ok = `
            import { getEmbeddingProvider } from '@/app-layer/ai/provider';
            import { assertAiSpendAllowed } from '@/app-layer/ai/budget';
            export async function fine(ctx) {
                await assertAiSpendAllowed(ctx);
                return getEmbeddingProvider().embed({ texts: ['x'] });
            }`;
        expect(USES_FACTORY.test(ok)).toBe(true);
        expect(CALLS_MODEL.test(ok)).toBe(true);
        expect(GATED.test(withoutImports(ok))).toBe(true);
    });

    it('does not mistake a COMPLETION bypass for a non-spending file', () => {
        // The case #1345's own table got wrong: `usecases/rag.ts` was listed
        // under embeddings and actually calls `.complete()`. A matcher that
        // only looked for `embed` would have missed the most expensive bypass
        // in the repo.
        const completionBypass = `const c = await getAiProvider().complete({ messages: [] });`;
        expect(USES_FACTORY.test(completionBypass) && CALLS_MODEL.test(completionBypass)).toBe(true);
    });

    it.each([
        ['a block docblock', '/** Uses getEmbeddingProvider().embed() for RAG. */'],
        ['a LINE comment', '// embeddings endpoint, so `getAiProvider().embed()` throws'],
        ['a trailing comment', 'const x = 1; // see getEmbeddingProvider().embed()'],
    ])('ignores %s that merely mentions a provider', (_label, prose) => {
        // All three spellings, because the first version of this test used
        // only the block form and `src/env.ts` entered the population off a
        // LINE comment — the case the test was for, in the form it did not
        // cover.
        const code = codeOnly(prose);
        expect(USES_FACTORY.test(code) && CALLS_MODEL.test(code)).toBe(false);
    });
});

/**
 * §5 — the CALLERS of a provider this guard exempts (#2596).
 *
 * §2's population is PROVIDERS: a file that imports an SDK and calls it. Two
 * of those are exempt because "its callers hold the RequestContext and are
 * where a budget decision belongs" — which is correct, and which §1-§4 cannot
 * check, because every caller is OUTSIDE their population. Measured: the
 * gated `usecases/invoice-scan.ts` and the ungated `jobs/classify-photo.ts`
 * were both invisible to this guard, so it answered "is each spending
 * MECHANISM gated" and could not answer "is each spending DECISION made".
 *
 * That gap shipped an unmetered paid vision call reachable from any photo
 * upload, while the sibling `askKnowledgeBase` call in the SAME job was gated
 * the whole time. That job and the `identifyPhoto` stack it called were
 * retired and then removed in the P10.8 follow-ups (owner ruling 2026-12-20),
 * which is why `identifyPhoto` is no longer an entry point here.
 *
 * The population is derived from the ENTRY POINT rather than from a list of
 * callers, so a second caller added later is covered the moment it exists —
 * a list is the thing that goes stale, and a new caller is exactly the case
 * this is for.
 */
const SPENDING_ENTRY_POINTS: Readonly<Record<string, string>> = {
    readInvoice: 'src/app-layer/ai/invoice-reader.ts',
    readPhotoHint: 'src/app-layer/ai/photo-hint-reader.ts',
    readFileKind: 'src/app-layer/ai/file-kind-reader.ts',
    readDeliveryNote: 'src/app-layer/ai/delivery-note-reader.ts',
    readSoilReport: 'src/app-layer/ai/soil-report-reader.ts',
};

/** The modules that DEFINE or orchestrate an entry point, not callers of it. */
const ENTRY_POINT_HOMES: readonly string[] = [
    'src/app-layer/ai/invoice-reader.ts',
    'src/app-layer/ai/photo-hint-reader.ts',
    'src/app-layer/ai/file-kind-reader.ts',
    'src/app-layer/ai/delivery-note-reader.ts',
    'src/app-layer/ai/soil-report-reader.ts',
];

function callersOf(fn: string): string[] {
    const call = new RegExp(`\\b${fn}\\s*\\(`);
    return ALL.map(rel).filter((p) => {
        if (ENTRY_POINT_HOMES.includes(p)) return false;
        const code = withoutImports(codeOnly(readFileSync(join(ROOT, p), 'utf8')));
        return call.test(code);
    });
}

describe('§5 every CALLER of an exempted provider makes the budget decision', () => {
    it('prints the caller population', () => {
        const rows = Object.keys(SPENDING_ENTRY_POINTS).map((fn) => `${fn}: ${callersOf(fn).length}`);
        console.log(`[ai-spend] callers of an exempted entry point — ${rows.join(', ')}`);
        const total = Object.keys(SPENDING_ENTRY_POINTS).reduce(
            (n, fn) => n + callersOf(fn).length,
            0,
        );
        // A population of zero would pass the assertion below vacuously, and
        // zero is also a real possibility if an entry point is renamed.
        expect(total).toBeGreaterThanOrEqual(2);
    });

    it.each(Object.entries(SPENDING_ENTRY_POINTS))(
        'every caller of %s is gated',
        (fn, provider) => {
            const callers = callersOf(fn);
            const ungated = callers.filter((p) => {
                const code = withoutImports(codeOnly(readFileSync(join(ROOT, p), 'utf8')));
                return !GATED.test(code) && !PLATFORM_ASSERTS.test(code);
            });
            expect({ entryPoint: fn, provider, ungated }).toEqual({
                entryPoint: fn,
                provider,
                ungated: [],
            });
        },
    );

    it('the entry points still exist — a rename would empty this section', () => {
        // Without this, renaming `readInvoice` makes §5 range over nothing
        // and pass forever, which is the failure this whole file is about.
        for (const [fn, provider] of Object.entries(SPENDING_ENTRY_POINTS)) {
            expect(Object.keys(DELIBERATELY_UNGATED)).toContain(provider);
            const home = ENTRY_POINT_HOMES.map((h) =>
                readFileSync(join(ROOT, h), 'utf8'),
            ).join('\n');
            expect(home).toContain(fn);
        }
    });
});
