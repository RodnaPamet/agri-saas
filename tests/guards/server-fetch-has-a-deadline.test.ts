/**
 * Every outbound `fetch` the SERVER makes carries an abort signal.
 *
 * Node's `fetch` has no default deadline, so an upstream that accepts a
 * connection and never answers holds the calling request (or worker slot) for
 * as long as it likes. The population is derived: every `fetch(` and every call
 * through an injected fetcher under `src/`, minus the files that run in a
 * browser. A new client is covered the day it is written.
 *
 * What this cannot see: whether the deadline covers the BODY. A timer cleared
 * once headers arrive satisfies "a signal is passed" and leaves the read
 * unbounded, so the second test refuses that shape by name.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');

/** Browser code without a `'use client'` line of its own. SHRINK-ONLY. */
const BROWSER_ONLY: Record<string, string> = {
    'src/lib/api-client.ts': 'the browser API client; the caller passes its own init',
    'src/lib/geo/bg-geometry-client.ts': 'reads a same-origin static file in the page',
    'src/lib/offline/sync.ts': 'the outbox drain; a slow rural upload must not be cut off',
    'src/lib/public-profile/publish-client.ts': 'called from the profile editor',
    'src/lib/share-card.ts': 'turns a data: URL into a blob, no network',
    'src/lib/telemetry/usage-client.ts': 'a keepalive beacon sent from the page',
};

/** Calls whose callee owns the deadline. Keyed by file. SHRINK-ONLY. */
const DEADLINE_IS_THE_CALLEES: Record<string, string> = {
    'src/lib/sources/document-fetch.ts': '`fetchPublicUrl`, passed `timeoutMs`',
    'src/app-layer/jobs/market-news-pull.ts': '`fetchFeed`, which sets its own signal',
};

const CALL = /(?<![\w$.])(?:(?:globalThis|this|deps|opts)\.)?(?:fetch|fetchImpl|doFetch|fetchFn|fetcher)\(/g;

/** The argument text of each fetch call in `code` that passes no signal. */
export function callsWithoutSignal(code: string): { total: number; missing: string[] } {
    const missing: string[] = [];
    let total = 0;
    for (const m of code.matchAll(CALL)) {
        const open = m.index + m[0].length - 1;
        // `async function fetch(` and the like declare rather than call.
        if (/function\s*$/.test(code.slice(0, m.index))) continue;
        let depth = 0;
        let end = open;
        for (; end < code.length; end++) {
            if (code[end] === '(') depth++;
            else if (code[end] === ')' && --depth === 0) break;
        }
        total++;
        const args = code.slice(open, end + 1);
        if (!/\bsignal\b/.test(args)) missing.push(args.replace(/\s+/g, ' ').slice(0, 80));
    }
    return { total, missing };
}

/** An abort timer cleared straight after the headers, before any body read. */
export function clearsTimerBeforeBody(code: string): boolean {
    const cleared = /^( *)\} finally \{\s*clearTimeout\(\w+\);\s*\}/m.exec(code);
    if (!cleared || !/new AbortController\(\)/.test(code)) return false;
    // Only the rest of the SAME function: a helper that clears after awaiting
    // the whole operation is fine, and its callers read bodies further down.
    const rest = code.slice(cleared.index + cleared[0].length);
    const end = rest.search(new RegExp(`^ {0,${Math.max(cleared[1].length - 1, 0)}}\\}`, 'm'));
    return /\.(?:json|text|arrayBuffer)\(\)/.test(end === -1 ? rest : rest.slice(0, end));
}

function sources(): { rel: string; code: string }[] {
    const out: { rel: string; code: string }[] = [];
    for (const abs of collectSourceFiles({ roots: ['src'], extensions: ['.ts', '.tsx'], floor: 1500, skipDirs: [] })) {
        const raw = fs.readFileSync(abs, 'utf8');
        if (!/fetch/i.test(raw)) continue;
        // Strings stay: `'use client'` is one.
        const code = blankNonCode(raw, { strings: false });
        if (/^\s*['"]use client['"]/.test(code)) continue;
        out.push({ rel: path.relative(ROOT, abs), code });
    }
    return out;
}

describe('server-side fetches have a deadline', () => {
    const files = sources();
    const findings = files.map((f) => ({ rel: f.rel, ...callsWithoutSignal(f.code) }));

    it('passes a signal at every call', () => {
        const total = findings.reduce((n, f) => n + f.total, 0);
        console.log(`[server-fetch-deadline] ${total} fetch calls in ${findings.filter((f) => f.total).length} files`);
        expect(total).toBeGreaterThan(40);

        const bad = findings
            .filter((f) => f.missing.length && !(f.rel in BROWSER_ONLY) && !(f.rel in DEADLINE_IS_THE_CALLEES))
            .map((f) => `${f.rel}: ${f.missing.join(' | ')}`);
        expect(bad).toEqual([]);
    });

    it('does not clear the deadline before reading the body', () => {
        const bad = files.filter((f) => clearsTimerBeforeBody(f.code)).map((f) => f.rel);
        expect(bad).toEqual([]);
    });

    it('carries no exemption that is no longer needed', () => {
        const needed = new Set(findings.filter((f) => f.missing.length).map((f) => f.rel));
        const stale = [...Object.keys(BROWSER_ONLY), ...Object.keys(DEADLINE_IS_THE_CALLEES)].filter((k) => !needed.has(k));
        expect(stale).toEqual([]);
    });

    it('can tell the two apart', () => {
        expect(callsWithoutSignal(`await fetch(url, { headers: h() })`).missing).toHaveLength(1);
        expect(callsWithoutSignal(`await this.fetchImpl(url)`).missing).toHaveLength(1);
        expect(callsWithoutSignal(`await fetch(url, { signal: AbortSignal.timeout(1) })`).missing).toEqual([]);
        expect(callsWithoutSignal(`prefetch(url); store.refetch(x)`).total).toBe(0);
        const early = [
            'async function get() {',
            '    const c = new AbortController();',
            '    try {',
            '        r = await f(c.signal);',
            '    } finally {',
            '        clearTimeout(t);',
            '    }',
            '    return r.text();',
            '}',
        ].join('\n');
        expect(clearsTimerBeforeBody(early)).toBe(true);
        expect(clearsTimerBeforeBody(early.replace('return r.text();', 'return r;') + '\nconst x = await r.json();')).toBe(false);
    });
});
