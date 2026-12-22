/**
 * Two address rules found while closing #3784's erasure gaps (2026-12-22).
 *
 * §1 — No case-insensitive filter inside a WRITE. Prisma's
 *      `mode: 'insensitive'` compiles to ILIKE with the raw value, where `_`
 *      and `%` are wildcards. In a read that over-matches a list; in a
 *      `deleteMany` / `updateMany` it changes rows nobody named. Erasure keyed
 *      on `ivan_petrov@…` deleted `ivan.petrov@…`'s outbox too. Exact
 *      equality on a lower-cased value, in SQL, is the shape for an address.
 *
 * §2 — No e-mail ADDRESS written into an audit row. `AuditLog` and the org
 *      chain are hash-chained, so a row cannot be rewritten after an erasure:
 *      an address written there outlives the person for ever. Name a member by
 *      id and an invitation by its id or invited DOMAIN (`invitedDomainOf`).
 *      Older rows that carry an address stay, and the privacy notice says so.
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
    code: blankNonCode(readFileSync(p, 'utf-8')),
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

/** `details:` / `summary:` interpolating something named like an address. */
const PROSE_ADDRESS = /\b(details|summary)\s*:\s*`[^`]*\$\{[^}]*[Ee]mail[^}]*\}/g;
/** An `email:`-like key inside a `detailsJson: { … }` object. */
const JSON_ADDRESS_KEY = /\b(email|toEmail|emailAddress)\s*:/;

export function auditAddresses(src: { rel: string; code: string }[]): string[] {
    const found: string[] = [];
    for (const f of src) {
        for (const m of f.code.matchAll(PROSE_ADDRESS)) {
            found.push(`${f.rel}:${f.code.slice(0, m.index).split('\n').length} ${m[1]}`);
        }
        for (const m of f.code.matchAll(/\bdetailsJson\s*:\s*\{/g)) {
            const obj = objectAt(f.code, m.index! + m[0].length - 1);
            if (JSON_ADDRESS_KEY.test(obj)) {
                found.push(`${f.rel}:${f.code.slice(0, m.index).split('\n').length} detailsJson`);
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

describe('§2 no e-mail address written into an audit row', () => {
    it('finds none in src/', () => {
        const objects = files.reduce((n, f) => n + [...f.code.matchAll(/\bdetailsJson\s*:\s*\{/g)].length, 0);
        const found = auditAddresses(files);
        console.log(`[audit-addresses] ${objects} detailsJson objects scanned; ${found.length} carry an address`);
        expect(objects).toBeGreaterThan(100);
        expect(found).toEqual([]);
    });

    it('the detector sees both shapes', () => {
        const src = [{
            rel: 'y.ts',
            code: [
                'details: `Removed member: ${membership.user.email}`,',
                'detailsJson: { after: { email: normalizedEmail, role } },',
                'detailsJson: { after: { invitedDomain: d, role } },',
            ].join('\n'),
        }];
        expect(auditAddresses(src)).toEqual(['y.ts:1 details', 'y.ts:2 detailsJson']);
    });
});

/**
 * §3 — A job or notifier that picks recipients from farm memberships never
 * picks an erased account. Erasure ends every membership EXCEPT a farm's only
 * ACTIVE OWNER (the last-OWNER trigger), so that one row would otherwise go on
 * receiving bells and mail that erasure just deleted.
 */
const RECIPIENT_ROOTS = ['src/app-layer/jobs/', 'src/app-layer/notifications/', 'src/lib/platform/'];
/**
 * Membership reads in those roots that pick no recipient. Empty: the one
 * candidate (`sharepoint-delta-sync`, which picks the admin the sync RUNS as)
 * must not pick an erased account either, for the API-key reason.
 */
const NOT_A_RECIPIENT_READ: Record<string, string> = {};

export function recipientReadsWithoutErasureFilter(src: { rel: string; code: string }[]): string[] {
    const found: string[] = [];
    for (const f of src) {
        if (!RECIPIENT_ROOTS.some((r) => f.rel.startsWith(r)) || NOT_A_RECIPIENT_READ[f.rel]) continue;
        for (const m of f.code.matchAll(/\.tenantMembership\.findMany\s*\(/g)) {
            const args = argsAt(f.code, m.index! + m[0].length - 1);
            const viaVariable = /where\s*:\s*memberWhere/.test(args) && /memberWhere[^;]*pseudonymisedAt\s*:\s*null/.test(f.code);
            if (!/pseudonymisedAt\s*:\s*null/.test(args) && !viaVariable) {
                found.push(`${f.rel}:${f.code.slice(0, m.index).split('\n').length}`);
            }
        }
    }
    return found;
}

describe('§3 membership-picked recipients exclude erased accounts', () => {
    it('every recipient read filters pseudonymisedAt', () => {
        const reads = files.filter((f) => RECIPIENT_ROOTS.some((r) => f.rel.startsWith(r)))
            .reduce((n, f) => n + [...f.code.matchAll(/\.tenantMembership\.findMany\s*\(/g)].length, 0);
        const found = recipientReadsWithoutErasureFilter(files);
        console.log(`[erased-recipients] ${reads} membership reads in job/notifier roots; ${found.length} unfiltered`);
        expect(reads).toBeGreaterThanOrEqual(7);
        expect(found).toEqual([]);
    });

    it('every exemption still names a file that reads memberships', () => {
        for (const rel of Object.keys(NOT_A_RECIPIENT_READ)) {
            const f = files.find((x) => x.rel === rel);
            expect(f && /\.tenantMembership\.findMany\s*\(/.test(f.code)).toBe(true);
        }
    });

    it('the detector sees an unfiltered read', () => {
        const src = [{ rel: 'src/app-layer/jobs/x.ts', code: "await prisma.tenantMembership.findMany({ where: { status: 'ACTIVE' } });" }];
        expect(recipientReadsWithoutErasureFilter(src)).toEqual(['src/app-layer/jobs/x.ts:1']);
    });
});
