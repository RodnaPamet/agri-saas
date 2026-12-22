/**
 * Address and recipient rules found while closing #3784's erasure gaps (2026-12-22).
 *
 * §1 — No case-insensitive filter inside a WRITE. Prisma's
 *      `mode: 'insensitive'` compiles to ILIKE with the raw value, where `_`
 *      and `%` are wildcards. In a read that over-matches a list; in a
 *      `deleteMany` / `updateMany` it changes rows nobody named. Erasure keyed
 *      on `ivan_petrov@…` deleted `ivan.petrov@…`'s outbox too. Exact
 *      equality on a lower-cased value, in SQL, is the shape for an address.
 *
 * (The audit-row address rule moves to its own PR with read-time
 *  resolution, so the audit screens keep naming who was removed or invited.)
 *
 * Source scan through `blankNonCode`, so a comment explaining a rule is not
 * reported as breaking it. Both populations print their size.
 */
import { readFileSync } from 'fs';
import { join, relative } from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = join(__dirname, '..', '..');

const files = collectSourceFiles({ roots: ['src'], skipDirs: ['generated', 'node_modules'], floor: 1000 })
    .filter((p) => !p.endsWith('.d.ts'))
    .map((p) => ({
    rel: relative(ROOT, p),
    // Strings KEPT: §1 reads `'insensitive'` and §3 reads `'ACTIVE'` / `'OWNER'`.
    code: blankNonCode(readFileSync(p, 'utf-8'), { strings: false }),
}));

/** The balanced `( … )` argument text starting at `open` (an index of `(`). */
function argsAt(code: string, open: number): string {
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '(') depth++;
        else if (code[i] === ')') { depth--; if (depth === 0) return code.slice(open, i + 1); }
    }
    return code.slice(open);
}

/** The balanced `{ … }` object text starting at `open` (an index of `{`). */
function objectAt(code: string, open: number): string {
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '{') depth++;
        else if (code[i] === '}') { depth--; if (depth === 0) return code.slice(open, i + 1); }
    }
    return code.slice(open);
}

const WRITE_CALL = /\.(deleteMany|updateMany|delete|update|upsert)\s*\(/g;
const INSENSITIVE = /mode\s*:\s*['"]insensitive['"]/;

export function insensitiveWrites(src: { rel: string; code: string }[]): string[] {
    const found: string[] = [];
    for (const f of src) {
        for (const m of f.code.matchAll(WRITE_CALL)) {
            const args = argsAt(f.code, m.index! + m[0].length - 1);
            if (INSENSITIVE.test(args)) {
                const line = f.code.slice(0, m.index).split('\n').length;
                found.push(`${f.rel}:${line} ${m[1]}`);
            }
        }
    }
    return found;
}

describe('§1 no case-insensitive filter inside a write', () => {
    it('finds none in src/', () => {
        const writes = files.reduce((n, f) => n + [...f.code.matchAll(WRITE_CALL)].length, 0);
        const found = insensitiveWrites(files);
        console.log(`[insensitive-writes] ${writes} write calls scanned in ${files.length} files; ${found.length} insensitive`);
        expect(writes).toBeGreaterThan(500);
        expect(found).toEqual([]);
    });

    it('the detector sees an insensitive filter in a delete, and not in a read', () => {
        const src = [{
            rel: 'x.ts',
            code: `await tx.a.deleteMany({ where: { toEmail: { equals: e, mode: 'insensitive' } } });
                   await tx.b.findMany({ where: { name: { contains: q, mode: 'insensitive' } } });`,
        }];
        expect(insensitiveWrites(src)).toEqual(['x.ts:1 deleteMany']);
    });
});

/**
 * §3 — A job, notifier or usecase that PICKS a person from farm memberships —
 * a recipient, or an actor a job runs as — never picks an erased account.
 * Erasure ends every membership EXCEPT a farm's only ACTIVE OWNER (the
 * last-OWNER trigger), so that row would otherwise go on receiving bells and
 * mail, or have weather alerts written as it while a live admin got nothing.
 *
 * Population (`findMany` and `findFirst`, never `count` — the last-owner
 * counts must agree with the trigger, which counts that row):
 *   - every membership read in jobs, notifiers and `src/lib/platform/`;
 *   - in usecases, a read that picks by role (`OWNER` / `ADMIN`) among ACTIVE
 *     members — the shape of "who should hear about this".
 * A read keyed on ONE named person (`userId: <value>`), or on ONE membership
 * row by its own id (`id: <value>`), is a check about that person or row, not
 * a pick, and is out of scope. `id: { in: [...] }` names several rows and
 * stays in scope.
 */
const RECIPIENT_ROOTS = ['src/app-layer/jobs/', 'src/app-layer/notifications/', 'src/lib/platform/'];
const USECASE_ROOT = 'src/app-layer/usecases/';
/** Unkeyed membership reads that pick nobody. Each needs a reason. */
const NOT_A_RECIPIENT_READ: Record<string, string> = {
    'src/app-layer/jobs/farm-record-pdf.ts':
        'A completeness check: "does any active member hold a certificate". Erasure clears '
        + 'the erased person\'s certificates, so their row cannot satisfy it.',
    'src/app-layer/jobs/market-prices-pull.ts':
        'Groups farms that share an owner so one person\'s farms count once in the '
        + 'price index. It notifies nobody, and an erased owner still owned those farms.',
};

const READ = /\.tenantMembership\.(findMany|findFirst)\s*\(/g;
// `userId: x` or the shorthand `{ userId, … }` — one named person's rows.
// The lookahead skips the spaces itself: `\s*(?!\{)` would backtrack over
// them and read `userId: { in: [...] }` (several people) as one.
const KEYED_ON_ONE_PERSON = /\buserId\s*:(?!\s*\{)|[{,]\s*userId\s*[,}]/;
// `id: x` or the shorthand `{ id, … }` — one membership row by its own key.
const KEYED_ON_ONE_ROW = /[{,]\s*id\s*:(?!\s*\{)|[{,]\s*id\s*[,}]/;
const PICKS_BY_ROLE = /role\s*:\s*(\{\s*in\s*:\s*\[[^\]]*'(OWNER|ADMIN)'|'(OWNER|ADMIN)')/;

/** The `where: { … }` object of a call's arguments, or '' when it has none inline. */
function whereOf(args: string): string {
    const m = /\bwhere\s*:\s*\{/.exec(args);
    if (!m) return '';
    let depth = 0;
    for (let i = m.index + m[0].length - 1; i < args.length; i++) {
        if (args[i] === '{') depth++;
        else if (args[i] === '}') { depth--; if (depth === 0) return args.slice(m.index, i + 1); }
    }
    return args.slice(m.index);
}

function inScope(rel: string, args: string): boolean {
    // Only the WHERE says whom the read is about; `select: { userId: true }`
    // must not make a pick look keyed.
    const where = whereOf(args);
    if (KEYED_ON_ONE_PERSON.test(where) || KEYED_ON_ONE_ROW.test(where)) return false;
    if (RECIPIENT_ROOTS.some((r) => rel.startsWith(r))) return true;
    return rel.startsWith(USECASE_ROOT) && PICKS_BY_ROLE.test(args) && /status\s*:\s*'ACTIVE'/.test(args);
}

export function recipientReadsWithoutErasureFilter(src: { rel: string; code: string }[]): {
    reads: number; unfiltered: string[];
} {
    let reads = 0;
    const unfiltered: string[] = [];
    for (const f of src) {
        if (NOT_A_RECIPIENT_READ[f.rel]) continue;
        for (const m of f.code.matchAll(READ)) {
            const args = argsAt(f.code, m.index! + m[0].length - 1);
            const viaVariable = /where\s*:\s*memberWhere/.test(args) && /memberWhere[^;]*pseudonymisedAt\s*:\s*null/.test(f.code);
            if (!viaVariable && !inScope(f.rel, args)) continue;
            reads += 1;
            if (!/pseudonymisedAt\s*:\s*null/.test(args) && !viaVariable) {
                unfiltered.push(`${f.rel}:${f.code.slice(0, m.index).split('\n').length} ${m[1]}`);
            }
        }
    }
    return { reads, unfiltered };
}

describe('§3 membership-picked people exclude erased accounts', () => {
    it('every pick filters pseudonymisedAt', () => {
        const { reads, unfiltered } = recipientReadsWithoutErasureFilter(files);
        console.log(`[erased-recipients] ${reads} membership picks in jobs, notifiers and usecases; ${unfiltered.length} unfiltered`);
        expect(reads).toBeGreaterThanOrEqual(15);
        expect(unfiltered).toEqual([]);
    });

    it('every exemption still names a file that reads memberships', () => {
        for (const rel of Object.keys(NOT_A_RECIPIENT_READ)) {
            const f = files.find((x) => x.rel === rel);
            expect(f && /\.tenantMembership\.(findMany|findFirst)\s*\(/.test(f.code)).toBe(true);
        }
    });

    it('the detector sees an unfiltered pick, in a job and in a usecase, and skips a keyed check or one row by id', () => {
        const src = [
            { rel: 'src/app-layer/jobs/x.ts', code: "await prisma.tenantMembership.findFirst({ where: { status: 'ACTIVE' } });" },
            { rel: 'src/app-layer/usecases/y.ts', code: "await db.tenantMembership.findMany({ where: { tenantId, status: 'ACTIVE', role: { in: ['OWNER', 'ADMIN'] } } });" },
            { rel: 'src/app-layer/usecases/z.ts', code: "await db.tenantMembership.findFirst({ where: { tenantId, userId: ctx.userId, status: 'ACTIVE', role: 'OWNER' } });" },
            { rel: 'src/app-layer/jobs/w.ts', code: "await db.tenantMembership.findFirst({ where: { userId: p.id, tenantId, status: 'ACTIVE' } });" },
            // One row by its own id: a check about that row, not a pick.
            { rel: 'src/app-layer/jobs/v.ts', code: "await db.tenantMembership.findFirst({ where: { id: membershipId, tenantId, status: 'ACTIVE' } });" },
            { rel: 'src/app-layer/jobs/u.ts', code: "await db.tenantMembership.findFirst({ where: { tenantId, id, status: 'ACTIVE' } });" },
            // Several rows by id stay a pick; `tenantId:` must not read as `id:`.
            { rel: 'src/app-layer/jobs/t.ts', code: "await db.tenantMembership.findMany({ where: { id: { in: ids }, status: 'ACTIVE' } });" },
            { rel: 'src/app-layer/jobs/s.ts', code: "await db.tenantMembership.findMany({ where: { tenantId: t, status: 'ACTIVE' } });" },
            { rel: 'src/app-layer/jobs/r.ts', code: "await db.tenantMembership.findMany({ where: { userId: { in: people }, status: 'ACTIVE' } });" },
        ];
        expect(recipientReadsWithoutErasureFilter(src)).toEqual({
            reads: 5,
            unfiltered: [
                'src/app-layer/jobs/x.ts:1 findFirst', 'src/app-layer/usecases/y.ts:1 findMany',
                'src/app-layer/jobs/t.ts:1 findMany', 'src/app-layer/jobs/s.ts:1 findMany',
                'src/app-layer/jobs/r.ts:1 findMany',
            ],
        });
    });
});
