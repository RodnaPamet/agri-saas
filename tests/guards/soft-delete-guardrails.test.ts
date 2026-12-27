/**
 * Soft-Delete CI Guardrails
 *
 * Scan tests that fail if code patterns that bypass soft-delete semantics
 * are introduced. Prevents regressions.
 */
import * as fs from 'fs';
import * as path from 'path';
import { readPrismaSchema } from '../helpers/prisma-schema';
import { blankNonCode } from '../helpers/blank-non-code';
import { SOFT_DELETE_MODELS } from '@/lib/soft-delete';
import { SOFT_DELETE_TARGETS } from '@/lib/security/classification';

const SRC_DIR = path.join(__dirname, '..', '..', 'src');
const PRISMA_FILE = path.join(__dirname, '..', '..', 'src', 'lib', 'prisma.ts');
const SOFT_DELETE_FILE = path.join(__dirname, '..', '..', 'src', 'lib', 'soft-delete.ts');

// This file used to carry its OWN hardcoded copy of the model list — the
// FOURTH, after SOFT_DELETE_TARGETS, SOFT_DELETE_MODELS and the integration
// test's `expected` array. It had already drifted: it still named the seven
// GRC models AND omitted Contract, so the route-scan below was checking the
// wrong set in both directions. Imported now.

/** Recursively collect .ts/.tsx files from a directory */
function collectFiles(dir: string, extensions = ['.ts', '.tsx']): string[] {
    const files: string[] = [];
    // Named throw (#875, #2385). `collectFiles(SRC_DIR)` is the only
    // top-level call and `src/` is mandatory.
    if (!fs.existsSync(dir)) {
        throw new Error(`soft-delete-guardrails: scan root does not exist: ${dir}`);
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            // Skip node_modules and .next
            if (entry.name === 'node_modules' || entry.name === '.next') continue;
            files.push(...collectFiles(fullPath, extensions));
        } else if (extensions.some(ext => entry.name.endsWith(ext))) {
            files.push(fullPath);
        }
    }
    return files;
}

describe('Soft-Delete CI Guardrails', () => {
    const allFiles = collectFiles(SRC_DIR);

    test('[soft-delete] reaches a real population — the denominator', () => {
        // Found by running `scripts/selector-teeth.mjs` against this file by
        // hand: `collectFiles` gutted to `return []` SURVIVED. Both consumers
        // of `allFiles` are ABSENCE assertions — route files must not call a
        // hard delete, and no file may contain a raw DELETE SQL string — so an
        // empty population satisfies them perfectly and reports compliance
        // having read nothing (#2377, #2407).
        //
        // This file could not be audited by CI at all: selector-teeth only
        // examines guard files CHANGED against the PR's base, and this one
        // needed no change, so no PR would ever bring it into the set. It was
        // also one of the three that #2404's run dropped at MAX_GUARDS=12.
        //
        // I previously recorded this file as already-floored. That was a
        // measurement error: I grepped for `toBeGreaterThan` and counted three
        // hits, but two are `indexOf(...) > -1` checks on one file's contents
        // and the third is a registry size. None bounds the SCANNED
        // population. The pattern was there; the subject was not.
        const routeFiles = allFiles.filter(
            (f) => f.includes('route.ts') && f.includes(path.sep + 'api' + path.sep),
        );
        console.log(
            `[soft-delete] ${allFiles.length} file(s) under src/, ${routeFiles.length} API route file(s)`,
        );
        expect(allFiles.length).toBeGreaterThan(500);
        // The derived subset too, since one consumer filters before asserting
        // and a filter that stopped matching empties it independently.
        expect(routeFiles.length).toBeGreaterThan(20);
    });

    test('soft-delete extension is wired in prisma.ts', () => {
        const content = fs.readFileSync(PRISMA_FILE, 'utf-8');
        // Prisma 7 — v5 `registerSoftDeleteMiddleware($use)` was replaced
        // by `withSoftDeleteExtension($extends)`. Pin the new symbol.
        expect(content).toContain('withSoftDeleteExtension');
        expect(content).toContain("import { withSoftDeleteExtension } from './soft-delete'");
    });

    test('SOFT_DELETE_MODELS agrees with the classification registry', () => {
        // Asserted on the RUNTIME set, not on the source text of
        // soft-delete.ts. The GRC teardown made SOFT_DELETE_MODELS DERIVE
        // from SOFT_DELETE_TARGETS (they had been hand-kept "mirrors", with
        // a third copy in the integration test), so the model literals no
        // longer appear in that file at all — a text scan for them now
        // asserts nothing about where the list actually comes from.
        expect([...SOFT_DELETE_MODELS].sort()).toEqual(
            SOFT_DELETE_TARGETS.map((t) => t.model).slice().sort(),
        );
        // The P0 models specifically — the ones with a real deletedAt column.
        for (const t of SOFT_DELETE_TARGETS.filter((x) => x.hasDeletedAt)) {
            expect(SOFT_DELETE_MODELS.has(t.model)).toBe(true);
        }
    });

    test('no route handler calls db.X.delete directly for soft-delete models (should use usecases)', () => {
        const routeFiles = allFiles.filter(f => f.includes('route.ts') && f.includes(path.sep + 'api' + path.sep));
        const violations: string[] = [];

        for (const file of routeFiles) {
            const content = fs.readFileSync(file, 'utf-8');
            const relPath = path.relative(SRC_DIR, file);

            for (const model of SOFT_DELETE_MODELS) {
                const lower = model.charAt(0).toLowerCase() + model.slice(1);
                // Check for direct db.model.delete or prisma.model.delete patterns
                const patterns = [
                    `db.${lower}.delete`,
                    `prisma.${lower}.delete`,
                    `.${lower}.deleteMany`,
                ];
                for (const pattern of patterns) {
                    if (content.includes(pattern)) {
                        violations.push(`${relPath}: contains "${pattern}" — use usecase instead`);
                    }
                }
            }
        }

        expect(violations).toEqual([]);
    });

    /**
     * Remove block and line comments so the scan reads code, not commentary.
     *
     * Delegates to the shared state-aware blanker (#1497). The two local
     * `.replace()` calls it replaces ran block comments FIRST, which is the
     * #1442 bug — a `//` line carrying a `/*` opens a block to a regex, and
     * the match runs to the next block-close marker, taking the real
     * lines with it. This
     * suite collects all of `src/`, where nine files hold such a line.
     *
     * Measured: the old order kept 130 of `src/middleware.ts`'s 326 non-blank
     * code lines, so a raw-SQL `DELETE` in the 196 it dropped would not have
     * been seen — a guard scanning less than it believes and reporting clean.
     *
     * Strings are deliberately KEPT (`blankNonCode`'s default), which is what
     * the third positive control below requires: a templated
     * `DELETE FROM "Evidence"` must still be visible to this scan.
     */
    function stripComments(src: string): string {
        return blankNonCode(src);
    }

    test('the comment stripper leaves code and removes commentary (self-check)', () => {
        expect(stripComments('/** DELETE FROM "Evidence" */\nconst a = 1;')).not.toContain('DELETE');
        expect(stripComments('// DELETE FROM "Evidence"\nconst a = 1;')).not.toContain('DELETE');
        expect(stripComments('const q = `DELETE FROM "Evidence"`;')).toContain('DELETE FROM');

        // The #1442 trigger, and the one assertion here that would have FAILED
        // before this stripper delegated to `blankNonCode`. A line comment
        // carrying a block-open is ordinary in this repo — nine files under
        // `src/` have one, always a comment naming a glob — and with block
        // comments stripped first it opened a block that ran to the next
        // block-close marker, deleting every real line in between.
        //
        // Without this case the self-check above passes either way, which is
        // the shape that let 24 copies of this helper carry the bug while
        // every suite reported clean.
        const trigger = [
            '// a comment naming /* a glob',
            'const q = `DELETE FROM "Evidence"`;',
            '/* a real docblock */',
            'const keep = 2;',
        ].join('\n');
        expect(stripComments(trigger)).toContain('DELETE FROM');
        expect(stripComments(trigger)).toContain('keep');
    });

    test('no raw SQL DELETE against soft-delete tables outside of approved files', () => {
        // Approved files that may contain raw DELETE:
        const APPROVED_RAW_DELETE_FILES = new Set([
            'soft-delete-operations.ts', // purgeEntity uses raw DELETE
            'retention-purge.ts',         // purgeSoftDeletedOlderThan uses raw DELETE
            'data-lifecycle.ts',          // purgeSoftDeletedOlderThan + purgeExpiredEvidence use raw DELETE
            'soft-delete-lifecycle.ts',   // purgeSoftDeleted uses raw DELETE
            'farm-erasure.ts',            // a farm deleted 30 days ago, removed for good
            'farm-media-retention.ts',    // an unused public-page image: the row goes only after its bytes
        ]);

        const violations: string[] = [];

        for (const file of allFiles) {
            const basename = path.basename(file);
            if (APPROVED_RAW_DELETE_FILES.has(basename)) continue;

            // Strip comments first. This scans for a SQL string, and a
            // comment explaining why a raw DELETE is dangerous necessarily
            // contains that string — `evidence-bytes.ts` was flagged for a
            // docstring while containing no SQL at all. A guard that fires on
            // prose teaches people to stop writing the prose.
            const content = stripComments(fs.readFileSync(file, 'utf-8'));
            const relPath = path.relative(SRC_DIR, file);

            for (const model of SOFT_DELETE_MODELS) {
                // Check for raw DELETE FROM "Model"
                if (content.includes(`DELETE FROM "${model}"`)) {
                    violations.push(`${relPath}: contains raw DELETE FROM "${model}" — only approved in purge files`);
                }
            }
        }

        expect(violations).toEqual([]);
    });

    describe('a soft delete is written on the transaction, never left to the extension (#3911)', () => {
        const names = [...SOFT_DELETE_MODELS].map((m) => m.charAt(0).toLowerCase() + m.slice(1));
        const CALL = new RegExp(`\\.\\s*(?:${names.join('|')})\\s*\\.\\s*(?:delete|deleteMany)\\s*\\(`, 'g');

        test('no app code calls delete on a soft-delete model', () => {
            const violations = allFiles.flatMap((file) => {
                const found = blankNonCode(fs.readFileSync(file, 'utf-8')).match(CALL) ?? [];
                return found.map((call) => `${path.relative(SRC_DIR, file)}: ${call.replace(/\s+/g, '')} — use updateMany with markDeleted()`);
            });
            expect(violations).toEqual([]);
        });

        test('CONTROL: the scan sees such a call, over lines too, and lets the others be', () => {
            expect('await db.evidence.delete({ where })'.match(CALL)).toHaveLength(1);
            expect('await tx\n    .fileRecord\n    .deleteMany({ where })'.match(CALL)).toHaveLength(1);
            expect('db.logEntry.deleteMany({}); storage.delete(key); db.asset.updateMany({})'.match(CALL)).toBeNull();
        });
    });

    test('soft-delete extension wraps audit extension (composition order)', () => {
        // Prisma 7 — the v5 registration-order check was replaced by an
        // outer/inner composition check. The chain in prisma.ts is:
        //   withSoftDeleteExtension( base.$extends(buildAuditExtension()) )
        // `$extends` runs the FIRST-declared extension first, so audit is
        // outermost: it sees the caller's `delete`, and soft-delete turns
        // that into an update further in. What this pins is that both stay
        // in the chain in that order, so the audit row names what the caller
        // asked for.
        const content = fs.readFileSync(PRISMA_FILE, 'utf-8');
        const softDeleteIdx = content.indexOf('withSoftDeleteExtension(');
        // Anchor on the call site inside buildExtended (`base.$extends(
        // buildAuditExtension())`) — this is unique vs the audit
        // function declaration earlier in the file. The wrapping
        // `withSoftDeleteExtension(` call must appear BEFORE the inner
        // `base.$extends(buildAuditExtension())` it wraps in source
        // order — i.e. soft-delete is outside, audit is inside.
        const auditCallIdx = content.indexOf('base.$extends(buildAuditExtension())');

        expect(softDeleteIdx).toBeGreaterThan(-1);
        expect(auditCallIdx).toBeGreaterThan(-1);
        expect(softDeleteIdx).toBeLessThan(auditCallIdx);
    });

    test('the SOFT_DELETE_MODELS allowlist is non-empty and has no duplicates', () => {
        // Was 'has exactly 11 models', counted by regexing eleven hardcoded
        // names out of the source. That number has been edited by every
        // teardown (Risk, then the seven GRC models) and the regex would
        // silently stop matching once the list moved to another file. A Set
        // cannot contain duplicates, so the real properties left are
        // non-emptiness and agreement with the registry (asserted above).
        expect(SOFT_DELETE_MODELS.size).toBe(SOFT_DELETE_TARGETS.length);
        expect(SOFT_DELETE_MODELS.size).toBeGreaterThan(0);
    });

    test('withDeleted helper is exported from soft-delete.ts', () => {
        const content = fs.readFileSync(SOFT_DELETE_FILE, 'utf-8');
        expect(content).toContain('export function withDeleted');
    });

    test('retention-purge.ts exists and exports purgeSoftDeletedOlderThan', () => {
        const retentionFile = path.join(SRC_DIR, 'lib', 'retention-purge.ts');
        expect(fs.existsSync(retentionFile)).toBe(true);
        const content = fs.readFileSync(retentionFile, 'utf-8');
        expect(content).toContain('export async function purgeSoftDeletedOlderThan');
    });

    test('all 5 models have deletedAt field in schema', () => {
        const schema = readPrismaSchema();

        for (const model of SOFT_DELETE_MODELS) {
            // Find the model block and check it contains deletedAt
            const modelRegex = new RegExp(`model ${model} \\{[^}]+\\}`, 's');
            const match = schema.match(modelRegex);
            expect(match).not.toBeNull();
            expect(match![0]).toContain('deletedAt');
            expect(match![0]).toContain('deletedByUserId');
        }
    });
});
