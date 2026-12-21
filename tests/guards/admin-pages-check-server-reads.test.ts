/**
 * An admin page that READS data on the server checks the caller on the server.
 *
 * `admin/layout.tsx` is a client component: it decides what is displayed, and
 * its server children are already in the response by then. The edge lets a
 * non-admin's admin PAGE request through on purpose. So a page that awaits a
 * query or a usecase needs its own check, which `/admin/billing` and
 * `/admin/ledger-integrity` lacked until 2026-12-22.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const ADMIN = 'src/app/t/[tenantSlug]/(app)/admin';

/** A server page whose read is safe without a check of its own, and why. */
const EXEMPT: Readonly<Record<string, string>> = {
    [`${ADMIN}/audit-log/page.tsx`]:
        '`listAuditLogs` asserts `assertCanAudit` itself, and an AUDITOR is meant to read it.',
};

function pages(dir: string, acc: string[] = []): string[] {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) pages(rel, acc);
        else if (e.name === 'page.tsx') acc.push(rel);
    }
    return acc;
}

function readsData(src: string): boolean {
    if (/^\s*['"]use client['"]/.test(src)) return false;
    return /\bprisma\.\w+\.\w+\(/.test(src) || /from\s*['"]@\/app-layer\/(usecases|repositories)\//.test(src);
}

function checksCaller(src: string): boolean {
    const code = blankNonCode(src);
    return /if\s*\([^;]*!ctx\.(?:permissions\.canAdmin|appPermissions\.admin\.\w+)[^;]*\)\s*notFound\(\)/.test(code);
}

describe('admin pages that read on the server check the caller there', () => {
    const all = pages(ADMIN);
    const readers = all.filter((rel) => readsData(fs.readFileSync(path.join(ROOT, rel), 'utf8')));

    it('sees the pages it is about', () => {
        console.log(`[admin-server-reads] ${readers.length} of ${all.length} admin pages read on the server`);
        expect(all.length).toBeGreaterThan(20);
        expect(readers).toEqual(
            expect.arrayContaining([`${ADMIN}/billing/page.tsx`, `${ADMIN}/ledger-integrity/page.tsx`]),
        );
    });

    it('every one of them refuses a caller without admin rights', () => {
        const open = readers.filter(
            (rel) => !(rel in EXEMPT) && !checksCaller(fs.readFileSync(path.join(ROOT, rel), 'utf8')),
        );
        expect(open).toEqual([]);
    });

    it('has no stale exemption', () => {
        for (const rel of Object.keys(EXEMPT)) expect(readers).toContain(rel);
    });
});
