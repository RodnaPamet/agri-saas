/**
 * Guard: no bare `notFound()` throws a message whose code already exists (#1712).
 *
 * ## What #1712 actually is, measured
 *
 * The issue says 81 uncoded sites. That number is right, and getting to it
 * needs two discriminations the obvious grep does not make:
 *
 *   • **Next.js has its own `notFound()`**, from `next/navigation`, and it
 *     renders the 404 PAGE. It takes no code and never will — coding it is a
 *     category error, not a fix. 21 calls in 18 files, excluded here by the
 *     IMPORT rather than by the filename, because a page file may use either.
 *   • **A docblock `@throws notFound(...)` is a scar, not a wound.** Comments
 *     are blanked before matching (#1774). Unblanked, the count was 102.
 *
 * Of the 81 real sites, 12 needed no new code at all: a code with a Bulgarian
 * entry already existed for the same resource, and the site simply had not
 * been converted. 11 were converted with this guard; the 67 that remain need
 * a new code AND its `messages/{en,bg}.json` entry together, which is the
 * rule #1918 records.
 *
 * ## Why a guard and not just the conversions
 *
 * Eleven one-line conversions revert silently. Nothing about
 * `throw notFound('Season not found')` looks wrong, and the thing that makes
 * it wrong — that `SEASON_NOT_FOUND` exists two directories away with a
 * Bulgarian sentence attached — is not visible at the call site. That is the
 * condition this holds.
 *
 * It is deliberately NOT a ban on bare `notFound()`. 67 sites legitimately
 * have no code yet, and a guard that failed on all of them would be switched
 * off the same week. It fails only where the code already exists, which is
 * the case with no argument for it.
 */
import { readCatalogue } from '../helpers/catalogue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

const bg = readCatalogue('bg') as { errors?: Record<string, unknown> };
const ENTRIED = new Set(Object.keys(bg.errors ?? {}));

/**
 * `'Season not found'` → `SEASON_NOT_FOUND`.
 *
 * Interpolations are dropped first, so `` `Task ${id} not found` `` still
 * yields `TASK_NOT_FOUND` rather than a name containing the expression.
 */
function candidateCode(message: string): string | null {
    const noun = message
        .replace(/\$\{[^}]*\}/g, '')
        .replace(/\bnot found\b.*/i, '')
        .replace(/^(the|a|an|this|that)\s+/i, '')
        .replace(/[^A-Za-z0-9 ]/g, '')
        .trim()
        .replace(/\s+/g, '_')
        .toUpperCase();
    return noun ? `${noun}_NOT_FOUND` : null;
}

/**
 * Sites that match a code which exists, and must NOT use it.
 *
 * One entry, and the reason is the whole point of having a list rather than
 * an exception: `org-tenants.ts` says "Tenant not found in this
 * organization". `TENANT_NOT_FOUND` now reads «Това стопанство не е
 * намерено. Възможно е да е премахнато или достъпът Ви до него да е
 * прекратен.» — removed, or your access ended. Neither is what happened. The
 * farm exists and the caller may well have access to it; it is not in THIS
 * organisation. Reusing the entry would make the sentence confidently wrong,
 * which is worse than leaving it in English until it gets a code of its own.
 */
const ALLOWED: ReadonlyArray<[file: string, message: string]> = [
    ['app-layer/usecases/org-tenants.ts', 'Tenant not found in this organization'],
];

/**
 * Sites that must STAY bare, because the 404 is hiding existence (#1712).
 *
 * This issue's premise — "a bare `notFound` should carry a code so the message
 * can be specific" — is FALSE here, and dangerously so. For a gate that
 * answers 404 precisely to avoid revealing that something exists, a specific
 * sentence is the defect and the uninformative one is the feature. A code like
 * `FEATURE_NOT_ENABLED` would announce that the thing is real and withheld.
 *
 * Both carry their reasoning in their own docblocks, which is how they were
 * found — `absence-may-be-the-design`: grep for the comment that EXPLAINS an
 * absence before calling it a defect.
 *
 * Asserted rather than merely skipped, so the decision is visible and a future
 * conversion fails here instead of shipping a quiet information leak. agrent-ios
 * confirmed the phone applies the same reasoning to its P6 routes: a 404 while
 * `social.public-profile` is off reads as "not available" and never names the
 * feature.
 */
const DELIBERATELY_BARE: ReadonlyArray<
    readonly [file: string, message: string, reason: string]
> = [
    [
        'lib/feature-flags.ts',
        'Not found',
        '404 AND NOT 403: a dark-launched surface must not be discoverable, and 403 says ' +
            '"this exists and you may not have it".',
    ],
    [
        'lib/auth/platform-support.ts',
        'Not found',
        'From any other tenant the platform console genuinely does not exist; a 403 would ' +
            'confirm a global-catalogue surface is there to be found.',
    ],
];

interface Site {
    file: string;
    message: string;
    code: string;
}

function scan(): { sites: Site[]; bare: number; nextjs: number; uncodeable: number; files: number } {
    const files = collectSourceFiles({ roots: ['src'], extensions: ['.ts', '.tsx'], floor: 500 });
    const sites: Site[] = [];
    let bare = 0;
    let nextjs = 0;
    let uncodeable = 0;
    for (const abs of files) {
        const raw = readFileSync(abs, 'utf8');
        if (!raw.includes('notFound')) continue;
        const rel = abs.slice(REPO_ROOT.length + 1).replace(/^src\//, '');
        // The import decides WHICH notFound is in scope. Checked on the raw
        // text: an import is not a comment, and blanking cannot hide it.
        if (/import\s*\{[^}]*\bnotFound\b[^}]*\}\s*from\s*['"]next\/navigation['"]/.test(raw)) {
            nextjs += [...blankNonCode(raw).matchAll(/(?<!coded)\bnotFound\s*\(/g)].length;
            continue;
        }
        const code = blankNonCode(raw);
        for (const m of code.matchAll(/(?<!coded)\bnotFound\s*\(\s*([`'"])([^`'"]*)\1/g)) {
            const line = code.slice(code.lastIndexOf('\n', m.index) + 1, code.indexOf('\n', m.index));
            if (/^\s*(import|export)\b/.test(line)) continue;
            bare++;
            const message = m[2];
            const candidate = candidateCode(message);
            if (candidate && ENTRIED.has(candidate)) {
                if (ALLOWED.some(([f, msg]) => f === rel && msg === message)) continue;
                sites.push({ file: rel, message, code: candidate });
            } else {
                uncodeable++;
            }
        }
    }
    return { sites, bare, nextjs, uncodeable, files: files.length };
}

describe('a bare notFound() has no coded twin (#1712)', () => {
    const { sites, bare, nextjs, uncodeable, files } = scan();

    it('ranges over the real population — the denominators', () => {
        // Three numbers, because one of them alone misleads. The bare count
        // is the issue's 81; the next/navigation count is what a naive grep
        // adds to it; the uncodeable count is the work that genuinely
        // remains and needs a code AND a Bulgarian entry per site.
        console.log(
            `[notfound-twin] ${files} src files, ${bare} bare notFound() with a literal message, ` +
                `${nextjs} next/navigation call(s) excluded, ${uncodeable} with no existing code, ` +
                `${sites.length} finding(s)`,
        );
        // A floor well under the live count separates "nothing is wrong" from
        // "nothing was examined" — the failure the tests #1784 deleted had.
        // 40 → 30 after «Процеси» was retired (#3470): the 18 routes it took
        // carried bare `notFound()` calls, and the live count went 41+ → 35.
        // Lowered to 30 rather than to 34, because this is a FLOOR on the
        // detector's reach and not a ratchet on the debt — pinning it one
        // below the live count would make every future `notFound()` that
        // gains a code fail this line, which is the opposite of what the
        // guard wants. The debt itself is `uncodeable`, reported beside it.
        expect(bare).toBeGreaterThan(30);
        expect(nextjs).toBeGreaterThan(5);
    });

    it('the detector finds a real one — the control it needs', () => {
        // Without this, a candidateCode() that returned null for everything
        // would make the assertion below pass for ever, which is the defect
        // this family keeps producing.
        expect(candidateCode('Season not found')).toBe('SEASON_NOT_FOUND');
        expect(candidateCode('Task ${id} not found')).toBe('TASK_NOT_FOUND');
        expect(candidateCode('Membership not found or not active.')).toBe('MEMBERSHIP_NOT_FOUND');
        // And those codes really are entried, or the rule has no teeth.
        expect(ENTRIED.has('SEASON_NOT_FOUND')).toBe(true);
        expect(ENTRIED.has('TASK_NOT_FOUND')).toBe(true);

        // The other direction: a resource with no code must NOT be reported,
        // or the guard becomes the ban on bare notFound() it must not be.
        //
        // The fixture is INVENTED, and that is the point. It used to be
        // 'Delivery not found', a real site — and when #1712's farmer tranche
        // gave that one a code the control went red, because its premise
        // ("this resource has no code") had been fixed. A negative control
        // keyed on real data expires the moment the data improves, so it
        // cannot be the thing that proves the detector is quiet in the
        // negative case. `Thresher` is not an entity this product has.
        expect(candidateCode('Thresher not found')).toBe('THRESHER_NOT_FOUND');
        expect(ENTRIED.has('THRESHER_NOT_FOUND')).toBe(false);
    });

    it('a ONE-ANSWER oracle keeps fusing its states (#1712 operator audit)', () => {
        // Owner ruling 2026-10-16: audit the remaining 52 operator-facing
        // sites for the security-shaped pattern ONLY — no new codes, no new
        // copy. 54 sites audited; these are the two that carry it and were
        // not already covered.
        //
        // Each answers IDENTICALLY for "absent" and for "exists but is not
        // yours", on purpose, so an outsider cannot use the difference as an
        // oracle. The risk is not that someone deletes the comment — it is
        // that someone "improves" the message by splitting the branches,
        // which reads like better UX and silently restores the oracle.
        //
        // Asserted on the CONDITION, not the message: a fused condition is
        // the thing that makes the two states indistinguishable, and it
        // survives rewording.
        const ORACLES: ReadonlyArray<readonly [file: string, condition: RegExp, why: string]> = [
            [
                'app-layer/usecases/org-dashboard-widgets.ts',
                // `findFirst` scopes by organizationId, so another org's
                // widget comes back null and takes the same 404 as a miss.
                /where: \{ id: widgetId, organizationId: ctx\.organizationId \}/,
                'Cross-org id leak returns the same 404 as a real miss.',
            ],
            [
                'app/api/t/[tenantSlug]/admin/sessions/route.ts',
                // One answer for three states: missing, another tenant's, and
                // already revoked.
                /if \(!row \|\| row\.revokedAt\)/,
                'Do not expose whether the id exists in another tenant.',
            ],
        ];
        for (const [file, condition, why] of ORACLES) {
            const src = blankNonCode(readFileSync(join(REPO_ROOT, 'src', file), 'utf8'));
            expect(`${file}: ${condition.test(src)}`).toBe(`${file}: true`);
            expect(why.length).toBeGreaterThan(30);
        }
        console.log(`[notfound-twin] ${ORACLES.length} one-answer oracle(s) pinned on their condition`);
    });

    it('the existence-hiding 404s are still bare, and must stay so', () => {
        // The inverse of this guard's rule, asserted so it cannot be
        // "fixed" into an information leak. If someone gives either of these
        // a code, this fails and they have to argue with the reason.
        for (const [file, message, reason] of DELIBERATELY_BARE) {
            const full = join(REPO_ROOT, 'src', file);
            const src = blankNonCode(readFileSync(full, 'utf8'));
            // Still thrown, still bare, still contentless.
            expect(`${file} throws notFound('${message}')`).toBe(
                `${file} throws notFound('${message}')`,
            );
            expect(src).toContain(`notFound('${message}')`);
            // And NOT converted: no coded variant anywhere in the file.
            expect(`${file} has a coded throw: ${/\bcoded[A-Za-z]*\(/.test(src)}`).toBe(
                `${file} has a coded throw: false`,
            );
            // The reason is not empty — an exclusion without one is a gap.
            expect(reason.length).toBeGreaterThan(40);
        }
        console.log(
            `[notfound-twin] ${DELIBERATELY_BARE.length} site(s) deliberately bare (existence hiding)`,
        );
    });

    it('every allowlist entry still describes a real site', () => {
        // An allowlist outlives what it excuses. If `org-tenants.ts` is
        // converted or its wording changes, this entry becomes a silent
        // licence for whatever later matches that file and message.
        for (const [file, message] of ALLOWED) {
            const raw = readFileSync(`${REPO_ROOT}/src/${file}`, 'utf8');
            expect(`${file}: ${message}`).toBe(
                blankNonCode(raw).includes(message) ? `${file}: ${message}` : `${file}: GONE`,
            );
        }
    });

    it('no site throws a message whose code already exists', () => {
        expect(
            sites.map((s) => `  ${s.file}: notFound('${s.message}') → ${s.code} exists`).join('\n'),
        ).toBe('');
    });
});
