#!/usr/bin/env node
/**
 * Does any tracker claim point at a CLOSED issue without saying so? — #2926
 *
 * ## The rule, and why it is a biconditional rather than "must be open"
 *
 * `deferral-comments-name-an-issue` already asks two questions: does this
 * comment defer to nothing, and if it names a tracker, is the tracker
 * real-shaped. It cannot ask the third — **is the named issue still open** —
 * because issue state is not in the tree.
 *
 * The obvious rule, "the named issue must be open", was measured and is mostly
 * false alarm: most of these numbers are closed BECAUSE the work was done,
 * which makes the comment legitimate history. A guard reporting two dozen
 * correct comments to catch one stale one is the guard somebody disables.
 *
 * So:
 *
 *   > A tracker claim naming a closed issue must SAY it is closed.
 *
 * Open issue named → nothing required; it is a live tracker. Closed issue
 * named → the claim must carry a token admitting it. Neither → the existing
 * guard's other arm already catches that. A reader then cannot be misled:
 * either the pointer is live, or the comment says it is not. Same shape as
 * `privacy-notice-freeze-is-enforced`, which ties a claim to its enforcement
 * in both directions.
 *
 * ## Why the number must FOLLOW the phrase
 *
 * Co-occurrence on a line is not a claim. Measured against the looser form:
 * `"accepted as the posture in #981 rather than tracked as a rota"`,
 * `"#2948: an implement has no engine and, if tracked at all, is physically"`
 * and a `docs/slos.md` changelog row all matched while claiming nothing. The
 * pattern therefore requires the `#N` to follow the preposition directly.
 *
 * ## `unaudited` is RED, and that is the whole point
 *
 * Zero stale sites is what a broken extraction produces, and it is
 * byte-identical to a clean audit. So an empty population, an unreadable
 * population, or any number whose state could not be resolved is `unaudited`
 * and fails — the `absence-reads-as-success` rule, copied from
 * `check-release-sboms.mjs` deliberately.
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** `tracked in/at/as/under/on #N`, the number immediately following. */
export const CLAIM = /\btracked\s+(?:in|at|as|under|on)\s+(?:\*\*)?#(\d{2,5})/gi;

/**
 * A claim that admits its tracker is finished. Deliberately generous: the
 * point is that a READER is not misled, and any of these words does that.
 */
export const ADMITS =
    /\b(closed|shipped|fixed\s+by|fixed\s+in|landed|superseded|historical|already\s+done|since\s+delivered|no\s+longer\s+open)\b/i;

/**
 * Files whose claims are ILLUSTRATIONS, not deferrals.
 *
 * Both of these quote claim strings as test input — a `TRACKER_CLAIM`
 * assertion over a literal `// Tracked in #NNNN.` comment — and the numbers
 * they use are
 * chosen precisely because they are the motivating cases. A detector that
 * reported them would report itself, which is the failure mode that makes a
 * guard get deleted.
 */
export const QUOTES_CLAIMS_AS_FIXTURES = new Set([
    'tests/guards/deferral-comments-name-an-issue.test.ts',
    'tests/unit/ci/tracker-claims.test.ts',
]);

/**
 * A floor, not an equality: the tree grows and claims come and go. It exists
 * so an extraction that stopped matching fails here instead of passing over
 * nothing. Measured 2026-12-04: 34 claim sites across 6,320 tracked files.
 */
export const MIN_CLAIMS = 15;

/** @returns {{file:string,line:number,number:number,text:string}[]} */
export function collectClaims(files, read) {
    const out = [];
    for (const file of files) {
        if (QUOTES_CLAIMS_AS_FIXTURES.has(file)) continue;
        let text;
        try {
            text = read(file);
        } catch {
            continue;
        }
        text.split('\n').forEach((line, i) => {
            for (const m of line.matchAll(CLAIM)) {
                out.push({ file, line: i + 1, number: Number(m[1]), text: line.trim() });
            }
        });
    }
    return out;
}

/**
 * @param {{file:string,line:number,number:number,text:string}[]} claims
 * @param {(n:number)=>('OPEN'|'CLOSED'|'MERGED'|undefined)} stateOf
 */
export function auditClaims(claims, stateOf) {
    const stale = [];
    const unresolved = [];
    for (const c of claims) {
        const state = stateOf(c.number);
        if (state === undefined) {
            unresolved.push(c);
            continue;
        }
        if (state === 'OPEN') continue;
        if (!ADMITS.test(c.text)) stale.push(c);
    }
    const verdict =
        claims.length < MIN_CLAIMS || unresolved.length > 0
            ? 'unaudited'
            : stale.length > 0
              ? 'stale'
              : 'clean';
    return { verdict, audited: claims.length, stale, unresolved };
}

export function formatReading(v) {
    const lines = [
        `[tracker-claims] verdict=${v.verdict} audited=${v.audited} (floor ${MIN_CLAIMS})`
        + ` stale=${v.stale.length} unresolved=${v.unresolved.length}`,
    ];
    for (const s of v.stale) {
        lines.push(`[tracker-claims]   STALE ${s.file}:${s.line} names #${s.number}, which is closed, without saying so`);
    }
    for (const u of v.unresolved) {
        lines.push(`[tracker-claims]   UNRESOLVED ${u.file}:${u.line} names #${u.number} — state unknown, so this audit proves nothing`);
    }
    return lines.join('\n');
}

const EXTENSIONS = ['*.ts', '*.tsx', '*.md', '*.mjs', '*.js', '*.yml'];

/**
 * Test-only overrides, following the convention `audit-exemptions.mjs` uses
 * for its own injectable inputs — deliberately NOT naming that script's env
 * vars here, because `audit-gate-no-ci-overrides` scans everything under
 * `scripts/` for them by literal name and is right to: they are levers that
 * would silently disarm the advisory gate, and a rule that derives from what a
 * lever DOES cannot afford an allowlist for prose that merely mentions one.
 * They let
 * `tests/unit/ci/tracker-claims.test.ts` SPAWN this script and assert its real
 * exit codes — which the SBOM audit's own test argues is strictly stronger than
 * importing the pure core, because it covers the CLI wiring and
 * `process.exit`. Never set outside a test.
 *
 *   TRACKER_FILES_OVERRIDE — JSON `{ "path": "file contents", … }`, used
 *                            instead of `git ls-files` and the real tree.
 *   TRACKER_STATE_OVERRIDE — JSON `{ "42": "CLOSED", … }`, used instead of the
 *                            GraphQL lookup. A number absent from it is
 *                            UNRESOLVED, which is how the `unaudited` path is
 *                            exercised without breaking the network.
 */
const FILES_OVERRIDE = process.env.TRACKER_FILES_OVERRIDE;
const STATE_OVERRIDE = process.env.TRACKER_STATE_OVERRIDE;

async function main() {
    const repo = process.env.GITHUB_REPOSITORY;
    if (!repo && !STATE_OVERRIDE) {
        console.error('GITHUB_REPOSITORY is not set.');
        process.exit(1);
    }

    /** @type {Record<string,string>|null} */
    const fakeTree = FILES_OVERRIDE ? JSON.parse(readFileSync(FILES_OVERRIDE, 'utf8')) : null;
    const files = fakeTree
        ? Object.keys(fakeTree)
        : execSync(`git ls-files ${EXTENSIONS.map((e) => `'${e}'`).join(' ')}`, {
              encoding: 'utf8',
              maxBuffer: 256 * 1024 * 1024,
          })
              .split('\n')
              .filter(Boolean);
    const claims = collectClaims(files, (f) =>
        fakeTree ? (fakeTree[f] ?? '') : readFileSync(f, 'utf8'),
    );

    // One batched GraphQL query. Per-number REST calls would be dozens of
    // requests against a bucket CI shares with the release job — measured
    // 2026-11-16, exhausting it starved a release into a six-minute timeout.
    const numbers = [...new Set(claims.map((c) => c.number))];
    const states = new Map();
    if (STATE_OVERRIDE) {
        for (const [k, v] of Object.entries(JSON.parse(readFileSync(STATE_OVERRIDE, 'utf8')))) {
            states.set(Number(k), v);
        }
    } else if (numbers.length > 0) {
        const [owner, name] = repo.split('/');
        const query = `query { repository(owner:"${owner}",name:"${name}") {\n${numbers
            .map((n) => `  n${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { number state } ... on PullRequest { number state } }`)
            .join('\n')}\n} }`;
        const token = process.env.GITHUB_TOKEN;
        const res = await fetch('https://api.github.com/graphql', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ query }),
        });
        if (!res.ok) {
            // Not a clean result. A lookup that could not run leaves every
            // number unresolved, which `auditClaims` already calls `unaudited`.
            console.error(`[tracker-claims] GraphQL lookup failed: HTTP ${res.status}`);
        } else {
            const body = await res.json();
            for (const v of Object.values(body?.data?.repository ?? {})) {
                if (v?.number) states.set(v.number, v.state);
            }
        }
    }

    const verdict = auditClaims(claims, (n) => states.get(n));
    console.log(formatReading(verdict));
    if (verdict.verdict === 'clean') {
        console.log(`[tracker-claims] every tracker claim either names a live issue or admits its tracker is finished.`);
    }
    // `clean` is the only passing verdict. `unaudited` fails on purpose.
    process.exit(verdict.verdict === 'clean' ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
    await main();
}
