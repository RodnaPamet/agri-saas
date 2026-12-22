/**
 * A server module may take COMPONENTS and TYPES from a `'use client'` module,
 * and nothing else.
 *
 * In an App Router build every export of a `'use client'` module becomes a
 * CLIENT REFERENCE at the server boundary — a component renders, but a
 * constant, an array or a helper function arrives as a proxy object. Using it
 * on the server does not fail at build time, in `tsc`, or in jest (which
 * resolves the real module); it fails at REQUEST time, in production only.
 *
 * Two measured instances, the reason this guard exists:
 *
 *   · `/f/{handle}` imported `PROFILE_REPORT_REASONS` from the report form and
 *     called `.map` on it: every public farm page answered 500 on the
 *     Lighthouse leg (owner ruling 2026-12-21's takedown PR, caught in CI).
 *   · the journal page imported `JOURNAL_PAGE_SIZE` from `JournalClient` and
 *     passed it as the first page's `limit`, so the server got a proxy where
 *     it meant 50.
 *
 * `cardvariants-server-import` is the same class for ONE symbol; this is the
 * general rule. The population is every module under `src/app` and
 * `src/app-layer` that is not itself `'use client'` — the code that runs on
 * the server. An imported name counts as a component when it is PascalCase
 * and not SCREAMING_CASE; `type` imports are erased and never cross.
 */
import { readFileSync, existsSync, statSync } from 'fs';
import path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

/**
 * True when the module's first statement is `'use client'`. A linear scan
 * past whitespace and comments rather than one regex: an alternation of
 * `\s` and comment forms under `*` can match the same text several ways and
 * backtrack exponentially (CodeQL js/redos).
 */
export function isClientModule(source: string): boolean {
    let i = 0;
    for (;;) {
        while (i < source.length && /\s/.test(source[i])) i++;
        if (source.startsWith('//', i)) {
            const nl = source.indexOf('\n', i);
            if (nl === -1) return false;
            i = nl + 1;
        } else if (source.startsWith('/*', i)) {
            const end = source.indexOf('*/', i + 2);
            if (end === -1) return false;
            i = end + 2;
        } else break;
    }
    return source.startsWith(`'use client'`, i) || source.startsWith(`"use client"`, i);
}

/** Names a server file imports by `{ … }` from each module specifier. */
export function namedValueImports(source: string): { spec: string; names: string[] }[] {
    const out: { spec: string; names: string[] }[] = [];
    for (const m of source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
        if (m[1]) continue; // `import type { … }` — erased
        const names = m[2]
            .split(',')
            .map((x) => x.trim())
            .filter((x) => x && !x.startsWith('type '))
            .map((x) => x.split(/\s+as\s+/)[0].trim());
        out.push({ spec: m[3], names });
    }
    return out;
}

/** A component crosses the boundary intact; anything else is a proxy. */
export function isComponentName(name: string): boolean {
    return /^[A-Z][a-z]/.test(name) && !/^[A-Z][A-Z0-9_]+$/.test(name);
}

function resolveLocal(fromFile: string, spec: string): string | null {
    let base: string;
    if (spec.startsWith('@/')) base = path.join(REPO_ROOT, 'src', spec.slice(2));
    else if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec);
    else return null;
    for (const c of [base, `${base}.tsx`, `${base}.ts`, `${base}/index.tsx`, `${base}/index.ts`]) {
        if (existsSync(c) && statSync(c).isFile()) return c;
    }
    return null;
}

describe('proof — the detector separates the two shapes', () => {
    it('recognises the directive, including after a comment block', () => {
        expect(isClientModule(`'use client';\nexport const X = 1;`)).toBe(true);
        expect(isClientModule(`/** doc */\n"use client";\n`)).toBe(true);
        expect(isClientModule(`import x from 'y';\n'use client';`)).toBe(false);
        expect(isClientModule(`// note\n/* a */ /* b */\n'use client'`)).toBe(true);
        // The CodeQL input shape: answers at once, and says no.
        expect(isClientModule('/*' + '*//*'.repeat(50_000))).toBe(false);
    });

    it('treats a component as safe and a constant or helper as a value', () => {
        expect(isComponentName('PublicProfileReport')).toBe(true);
        expect(isComponentName('PROFILE_REPORT_REASONS')).toBe(false);
        expect(isComponentName('JOURNAL_PAGE_SIZE')).toBe(false);
        expect(isComponentName('formatThing')).toBe(false);
    });

    it('ignores type-only imports, which are erased', () => {
        const imports = namedValueImports(
            `import type { A } from './a';\nimport { type B, C, D as E } from './b';`,
        );
        expect(imports).toEqual([{ spec: './b', names: ['C', 'D'] }]);
    });
});

describe('server modules import no values from client modules', () => {
    const files = collectSourceFiles({
        roots: ['src'],
        // `coverage` / `dist` are real directory names under `src`.
        skipDirs: ['node_modules', 'generated'],
        floor: 1000,
    });
    const isClient = new Map(files.map((f) => [f, isClientModule(readFileSync(f, 'utf8'))]));
    const servers = files.filter((f) => {
        const rel = path.relative(REPO_ROOT, f);
        return (rel.startsWith('src/app/') || rel.startsWith('src/app-layer/')) && !isClient.get(f);
    });

    it('found both populations — an empty side would pass over nothing', () => {
        const clientCount = [...isClient.values()].filter(Boolean).length;
        console.log(`[server-client-value-imports] ${servers.length} server modules, ${clientCount} client modules`);
        expect(servers.length).toBeGreaterThan(500);
        expect(clientCount).toBeGreaterThan(100);
    });

    it('no server module takes a non-component value from a client module', () => {
        const offenders: string[] = [];
        for (const f of servers) {
            // Comments blanked, string literals kept — the module specifier IS
            // a string — so an import quoted in a docblock is not counted.
            const code = blankNonCode(readFileSync(f, 'utf8'), { strings: false });
            for (const { spec, names } of namedValueImports(code)) {
                const target = resolveLocal(f, spec);
                if (!target || !isClient.get(target)) continue;
                const values = names.filter((n) => !isComponentName(n));
                if (values.length) {
                    offenders.push(
                        `${path.relative(REPO_ROOT, f)} <- ${path.relative(REPO_ROOT, target)}: ${values.join(', ')}`,
                    );
                }
            }
        }
        expect(offenders).toEqual([]);
    });
});
