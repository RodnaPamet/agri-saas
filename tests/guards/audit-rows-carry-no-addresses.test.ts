/**
 * No audit row names a person by ADDRESS or display name (2026-12-22).
 *
 * `AuditLog`, `OrgAuditLog` and `PlatformAuditLog` are hash-chained: a row
 * cannot be rewritten after it is written, so an address put into one outlives
 * its owner's erasure for ever. Writers name a member by user id and an
 * invitation by its id (or the invited DOMAIN, `invitedDomainOf`); the audit
 * screen puts the name back at read time (`resolveAuditSubjects`). Rows
 * written before this rule still hold addresses and stay; the registry and
 * the record of processing say so.
 *
 * The population is DERIVED: every call to a core chain writer, plus every
 * call to a helper whose name says "audit" and whose body calls one (that is
 * how SCIM's `emitScimAudit` is found, which forwards whatever it is given).
 * Each call's argument text is checked for:
 *
 *   - an interpolation naming an address or a person's name
 *     (`${user.email}`, `${input.displayName}`), anywhere in the call, so a
 *     ternary in `details:` is covered as well as a plain template;
 *   - an address-like KEY, by suffix as well as exactly (`email:`,
 *     `ownerEmail:`, `toEmail:`), and in SHORTHAND (`{ email, role }`);
 *   - `displayName` / `userName` the same way.
 *
 * Source text through `blankNonCode` with strings kept, so a comment
 * explaining the rule is not reported as breaking it.
 */
import { readFileSync } from 'fs';
import { join, relative } from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = join(__dirname, '..', '..');

interface Src { rel: string; code: string }

const CORE_WRITERS = ['logEvent', 'appendAuditEntry', 'appendOrgAuditEntry', 'appendPlatformAuditEntry'];

/** The balanced `( … )` text starting at `open` (an index of `(`). */
function argsAt(code: string, open: number): string {
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '(') depth++;
        else if (code[i] === ')') { depth--; if (depth === 0) return code.slice(open, i + 1); }
    }
    return code.slice(open);
}

/** The balanced `{ … }` body starting at `open` (an index of `{`). */
function bodyAt(code: string, open: number): string {
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '{') depth++;
        else if (code[i] === '}') { depth--; if (depth === 0) return code.slice(open, i + 1); }
    }
    return code.slice(open);
}

const callsTo = (name: string) => new RegExp(`\\b${name}\\s*\\(`, 'g');

/** Helpers named like `…Audit…` whose body calls a core writer. */
export function auditHelpers(src: Src[]): string[] {
    const found = new Set<string>();
    const decl = /\bfunction\s+(\w*[Aa]udit\w*)\s*(?:<[^>]*>)?\s*\(/g;
    for (const f of src) {
        for (const m of f.code.matchAll(decl)) {
            const name = m[1]!;
            if (CORE_WRITERS.includes(name)) continue;
            const params = argsAt(f.code, m.index! + m[0].length - 1);
            const open = f.code.indexOf('{', m.index! + m[0].length - 1 + params.length);
            if (open < 0) continue;
            const body = bodyAt(f.code, open);
            if (CORE_WRITERS.some((w) => callsTo(w).test(body))) found.add(name);
        }
    }
    return [...found].sort();
}

/**
 * An interpolation naming an address or a person's name — unless it goes
 * through `invitedDomainOf`, which keeps the domain only.
 */
const INTERPOLATION = /\$\{([^}]*)\}/g;
const NAMES_A_PERSON = /[Ee]mail|displayName|userName/;
function interpolatesAPerson(args: string): boolean {
    return [...args.matchAll(INTERPOLATION)].some(
        (m) => NAMES_A_PERSON.test(m[1]!) && !/^\s*invitedDomainOf\(/.test(m[1]!),
    );
}
/** An address / person-name KEY, by suffix, or in shorthand. */
const KEY = /(?:\b\w*(?:[Ee]mail|displayName|userName)\w*\s*:)|(?:[{,]\s*\w*(?:[Ee]mail|displayName|userName)\w*\s*[,}])/;

export function auditWritesWithAddresses(src: Src[], writers: string[]): { site: string; why: string }[] {
    const out: { site: string; why: string }[] = [];
    for (const f of src) {
        for (const w of writers) {
            for (const m of f.code.matchAll(callsTo(w))) {
                // Skip the helper's own declaration (`function emitScimAudit(`).
                if (/function\s+$/.test(f.code.slice(Math.max(0, m.index! - 9), m.index))) continue;
                const args = argsAt(f.code, m.index! + m[0].length - 1);
                const why = interpolatesAPerson(args) ? 'interpolation' : KEY.test(args) ? `key ${args.match(KEY)![0].trim()}` : null;
                if (why) out.push({ site: `${f.rel}:${f.code.slice(0, m.index).split('\n').length} ${w}`, why });
            }
        }
    }
    return out;
}

/** Every call to a writer, for the denominator. */
function writeCount(src: Src[], writers: string[]): number {
    let n = 0;
    for (const f of src) for (const w of writers) n += [...f.code.matchAll(callsTo(w))].length;
    return n;
}

describe('audit rows carry no address (2026-12-22)', () => {
    const files: Src[] = collectSourceFiles({ roots: ['src'], skipDirs: ['generated', 'node_modules'], floor: 1000 })
        .filter((p) => !p.endsWith('.d.ts'))
        .map((p) => ({ rel: relative(ROOT, p), code: blankNonCode(readFileSync(p, 'utf-8'), { strings: false }) }));
    const helpers = auditHelpers(files);
    const writers = [...CORE_WRITERS, ...helpers];

    it('derives the helpers, and SCIM\'s is among them', () => {
        console.log(`[audit-addresses] ${writers.length} writers (${helpers.join(', ')}); ${writeCount(files, writers)} calls`);
        expect(helpers).toContain('emitScimAudit');
        expect(writeCount(files, writers)).toBeGreaterThan(250);
    });

    it('no writer call puts an address or a display name into a row', () => {
        expect(auditWritesWithAddresses(files, writers)).toEqual([]);
    });

    it('the detector sees what it is meant to see', () => {
        const src = (code: string): Src[] => [{ rel: 'x.ts', code }];
        const ws = [...CORE_WRITERS, 'emitThingAudit'];
        // Each of these must be reported…
        for (const bad of [
            'logEvent(db, ctx, { details: ok ? `Assigned to ${m.user.email}` : `x` });',
            'appendAuditEntry({ detailsJson: { ownerEmail: email } });',
            'appendOrgAuditEntry({ detailsJson: { inviteId, email, role } });',
            'emitThingAudit(t, "A", id, { displayName, role });',
            'appendPlatformAuditEntry({ detailsJson: { toEmail: x } });',
        ]) {
            expect([bad, auditWritesWithAddresses(src(bad), ws).length]).toEqual([bad, 1]);
        }
        // …and these must not.
        for (const good of [
            'logEvent(db, ctx, { details: `Removed member ${m.user.id}` });',
            'appendAuditEntry({ detailsJson: { detail: `expected domain ${invitedDomainOf(invite.email) ?? "-"}` } });',
            'appendAuditEntry({ detailsJson: { invitedDomain: d, ownerUserId: u } });',
            'function emitThingAudit(a: string, details: Record<string, unknown>) { return appendAuditEntry({ detailsJson: details }); }',
        ]) {
            expect([good, auditWritesWithAddresses(src(good), ws)]).toEqual([good, []]);
        }
        expect(auditHelpers(src(
            'async function emitThingAudit(a: string) { await appendAuditEntry({}); }\nfunction auditNothing() { return 1; }',
        ))).toEqual(['emitThingAudit']);
    });
});
