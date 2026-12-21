/**
 * A reader that asks "is this farm public?" of `FarmBrand.published` must also
 * ask whether a moderator took the page down — owner ruling 2026-12-21.
 *
 * `removedByModerationAt` is an OVERRIDE on top of the owner's switch, never a
 * write to it: a takedown leaves `published: true` so a restore knows the owner
 * still wants the page up. That makes `published: true` alone the wrong
 * question everywhere it is used as a disclosure rule — the referral list and
 * the exchange's farm attribution both show a farm's public NAME on that test,
 * and would go on showing a taken-down farm's name to every other farm.
 *
 * The projection is unaffected by construction (a takedown deletes the row),
 * so this ranges over `FarmBrand` reads only, derived from the source tree.
 * Comments are blanked first, so a docblock EXPLAINING the rule is not read as
 * a reader of it.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const SRC = path.join(ROOT, 'src');

function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) {
            if (name === 'generated' || name === 'node_modules') continue;
            walk(p, out);
        } else if (/\.(ts|tsx)$/.test(name)) {
            out.push(p);
        }
    }
    return out;
}

/** The argument text of every `farmBrand.findX(` call, bounded by paren depth. */
function farmBrandReads(code: string): string[] {
    const out: string[] = [];
    const re = /farmBrand\s*\.\s*(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|count)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code))) {
        let depth = 1;
        let i = m.index + m[0].length;
        for (; i < code.length && depth > 0; i += 1) {
            if (code[i] === '(') depth += 1;
            else if (code[i] === ')') depth -= 1;
        }
        out.push(code.slice(m.index, i));
    }
    return out;
}

/** The text of the call's `where: { … }`, bounded by brace depth, or ''. */
function whereOf(call: string): string {
    const m = /where\s*:\s*\{/.exec(call);
    if (!m) return '';
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < call.length && depth > 0; i += 1) {
        if (call[i] === '{') depth += 1;
        else if (call[i] === '}') depth -= 1;
    }
    return call.slice(m.index, i);
}

/** `published: true` inside the call's WHERE — a disclosure GATE. */
const GATES_ON_PUBLISHED = {
    test: (call: string): boolean => /published\s*:\s*true/.test(whereOf(call)),
};

/**
 * A read that GATES on `published: true` in its WHERE without also requiring
 * `removedByModerationAt: null` there. A SELECT of `published` is not graded:
 * those callers either withdraw regardless or hand the decision to
 * `projectFarmBrand`, which reads the hold itself.
 */
function violations(code: string): string[] {
    return farmBrandReads(code).filter(
        (call) => GATES_ON_PUBLISHED.test(call)
            && !/removedByModerationAt\s*:\s*null/.test(whereOf(call)),
    );
}

describe('FarmBrand readers respect a moderation takedown (2026-12-21)', () => {
    const files = walk(SRC);
    const sources = files.map((f) => ({ f, code: blankNonCode(readFileSync(f, 'utf8')) }));
    const gated = sources.flatMap(({ f, code }) =>
        farmBrandReads(code)
            .filter((c) => GATES_ON_PUBLISHED.test(c))
            .map(() => path.relative(ROOT, f)),
    );

    it('ranges over a real population', () => {
        console.log(`[farm-brand-published-readers] files=${files.length} gated_reads=${gated.length}`);
        expect(files.length).toBeGreaterThan(500);
        // The referral list and the exchange attribution, today.
        expect(gated.length).toBeGreaterThanOrEqual(2);
    });

    it('every read gating on `published: true` also requires `removedByModerationAt: null`', () => {
        const bad = sources.flatMap(({ f, code }) =>
            violations(code).map(() => path.relative(ROOT, f)),
        );
        expect(bad).toEqual([]);
    });

    describe('the detector can fail — crafted sources', () => {
        it('DETECTS a published-only read', () => {
            const src = `db.farmBrand.findMany({ where: { tenantId: { in: ids }, published: true }, select: { x: true } })`;
            expect(violations(src)).toHaveLength(1);
        });
        it('PASSES a read that also checks the hold', () => {
            const src = `db.farmBrand.findMany({ where: { published: true, removedByModerationAt: null } })`;
            expect(violations(src)).toHaveLength(0);
        });
        it('does not grade a SELECT of `published`', () => {
            const src = `db.farmBrand.findFirst({ where: { tenantId }, select: { published: true } })`;
            expect(violations(src)).toHaveLength(0);
        });
    });
});
