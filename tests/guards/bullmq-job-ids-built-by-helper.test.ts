/**
 * Every BullMQ custom `jobId` is built by `jobIdFor` (`src/app-layer/jobs/job-id.ts`).
 *
 * ## The defect this exists for
 *
 * BullMQ 6 throws `Custom Id cannot contain :` for an id with a colon that
 * does not split into exactly three parts. Two ids on main were colon-joined
 * templates of four and five parts. As a result every quiet-hours farm
 * notification threw at its deferral step, and every webhook-triggered sync
 * pull was never queued. A third id worked only because it had three parts.
 * Nothing was red: the unit suites mock the queue, so BullMQ's validation
 * never ran.
 *
 * ## What this checks
 *
 * The population is every `enqueue(` call in `src/` and `scripts/` that passes
 * a `jobId`, derived from the source rather than listed. Each one must build
 * its id with `jobIdFor(`, either inline or through a `const jobId =
 * jobIdFor(` in the same file. And no file may give `jobId` a raw string or
 * template containing a colon. The real-Queue behaviour is executed in
 * `tests/integration/bullmq-real-api.test.ts`.
 */
import { readFileSync } from 'node:fs';

import { jobIdFor } from '@/app-layer/jobs/job-id';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

interface Site {
    file: string;
    builtByHelper: boolean;
    text: string;
}

/** The argument span of each `enqueue(` call, balanced on parentheses. */
function enqueueSpans(src: string): string[] {
    const spans: string[] = [];
    const re = /\benqueue\s*(?:<[^>]*>)?\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
        let depth = 1;
        let i = m.index + m[0].length;
        for (; i < src.length && depth > 0; i += 1) {
            if (src[i] === '(') depth += 1;
            else if (src[i] === ')') depth -= 1;
        }
        spans.push(src.slice(m.index, i));
    }
    return spans;
}

function collect(): { sites: Site[]; rawColonIds: string[] } {
    const files = collectSourceFiles({
        roots: ['src', 'scripts'],
        extensions: ['.ts'],
        skipDirs: ['node_modules', '.next', '.git'],
        floor: 500,
    });
    const sites: Site[] = [];
    const rawColonIds: string[] = [];
    for (const file of files) {
        // Comments blanked, strings kept: an id IS a string literal.
        const src = blankNonCode(readFileSync(file, 'utf8'));
        if (!src.includes('jobId')) continue;
        const rel = file.slice(REPO_ROOT.length + 1);
        const constFromHelper = /\bconst\s+jobId\s*=\s*jobIdFor\s*\(/.test(src);

        for (const span of enqueueSpans(src)) {
            const prop = /\bjobId\b(\s*:\s*([^,}\n]+))?/.exec(span);
            if (!prop) continue;
            const value = prop[2]?.trim();
            const builtByHelper = value === undefined
                ? constFromHelper // shorthand `{ jobId }`
                : /^jobIdFor\s*\(/.test(value);
            sites.push({ file: rel, builtByHelper, text: prop[0].replace(/\s+/g, ' ') });
        }

        for (const m of src.matchAll(/\bjobId\s*[:=]\s*(`[^`]*`|'[^']*'|"[^"]*")/g)) {
            if (m[1]!.includes(':')) rawColonIds.push(`${rel}: ${m[0]}`);
        }
    }
    return { sites, rawColonIds };
}

describe('BullMQ job ids are built by jobIdFor', () => {
    const { sites, rawColonIds } = collect();

    it('finds the enqueue sites that name a job (the denominator)', () => {
        console.log(`[bullmq-job-ids] ${sites.length} enqueue site(s) pass a jobId`);
        for (const s of sites) console.log(`[bullmq-job-ids]   ${s.file} → ${s.text}`);
        // Five measured 2026-12-22: push-summary, person-push-summary,
        // sync-pull, farm-record, landscape-scan. A floor, so an extraction
        // that stopped matching fails instead of passing over nothing.
        expect(sites.length).toBeGreaterThanOrEqual(5);
    });

    it('every one builds its id with jobIdFor', () => {
        expect(sites.filter((s) => !s.builtByHelper)).toEqual([]);
    });

    it('no jobId is a raw string or template containing a colon', () => {
        expect(rawColonIds).toEqual([]);
    });

    it('the detector sees a raw colon template (control)', () => {
        const fake = "await enqueue('x', {}, { jobId: `x:${a}:${b}:${c}` });";
        const m = /\bjobId\s*[:=]\s*(`[^`]*`|'[^']*'|"[^"]*")/.exec(fake);
        expect(m?.[1]).toContain(':');
        const span = enqueueSpans(fake)[0]!;
        const value = /\bjobId\b(\s*:\s*([^,}\n]+))?/.exec(span)?.[2]?.trim();
        expect(value && /^jobIdFor\s*\(/.test(value)).toBeFalsy();
    });
});

describe('jobIdFor', () => {
    it('never contains a colon, whatever the parts hold', () => {
        const id = jobIdFor('sync-pull', 't-1', 'SHAREPOINT', 'driveItem', 'b!x:y:z/' + 'q'.repeat(300));
        expect(id).not.toContain(':');
        expect(id.startsWith('sync-pull/t-1/SHAREPOINT/driveItem/~')).toBe(true);
    });

    it('keeps plain parts readable', () => {
        expect(jobIdFor('push-summary', 'cmx1', 'u-2', '2026-11-14')).toBe('push-summary/cmx1/u-2/2026-11-14');
    });

    it('is a pure function of its parts — the whole point of a dedupe id', () => {
        expect(jobIdFor('k', 'a:b')).toBe(jobIdFor('k', 'a:b'));
        expect(jobIdFor('k', 'a:b')).not.toBe(jobIdFor('k', 'a:c'));
    });

    it('cannot make two different part lists collide through the separator', () => {
        // A part containing the separator is hashed, so it cannot impersonate
        // two plain parts.
        expect(jobIdFor('k', 'a/b')).not.toBe(jobIdFor('k', 'a', 'b'));
    });

    it('refuses a kind that is not a plain token', () => {
        expect(() => jobIdFor('push:summary')).toThrow();
    });
});
