/**
 * The cadastre lookup's index job runs on its OWN queue and worker (#3307).
 *
 * ## What goes wrong without this
 *
 * One `cadastre-lookup-index` job walks the КАИС OpenData directory tree —
 * 150–300 sequential reads with a 20 s timeout each, plus a download. The
 * lookup's Redis claim drops a claim after `CADASTRE_LOOKUP_CLAIM_STALE_MS`, so
 * on its own it cannot hold the "at most three walks at once" line through a
 * slow portal: every walk that outlives the cutoff frees a slot for another.
 * On the main worker (`concurrency: 5`) those walks would then take every slot,
 * and the main worker is the one that runs `process-outbox`, the email path.
 *
 * The bound is therefore structural: the job's own Worker has
 * `concurrency: CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT`. Like
 * `push-has-its-own-queue`, this holds the three files that must agree —
 * `types.ts` (name + routing set), `queue.ts` (factory + routing) and
 * `scripts/worker.ts` (the consumer) — plus the concurrency number, which is
 * written in the worker as a literal and documented as the lookup's constant.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { REPO_ROOT as ROOT } from '../helpers/collect-files';
import {
    CADASTRE_LOOKUP_QUEUE_JOBS,
    CADASTRE_LOOKUP_QUEUE_NAME,
    PUSH_QUEUE_JOBS,
    PUSH_QUEUE_NAME,
    QUEUE_NAME,
    SOIL_QUEUE_JOBS,
    SOIL_QUEUE_NAME,
    JOB_DEFAULTS,
} from '@/app-layer/jobs/types';
import { CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT } from '@/lib/cadastre/lookup-index';

const code = (rel: string): string => blankNonCode(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

describe('the cadastre lookup index job has its own queue', () => {
    it('routes the КАИС portal jobs, and nothing else, to a distinct queue', () => {
        // #3333 added the folder map walk: the same portal, the same reason to
        // keep it off the main worker.
        expect([...CADASTRE_LOOKUP_QUEUE_JOBS]).toEqual(['cadastre-lookup-index', 'cadastre-owners-fetch', 'cadastre-folder-map']);
        expect(new Set([QUEUE_NAME, SOIL_QUEUE_NAME, PUSH_QUEUE_NAME, CADASTRE_LOOKUP_QUEUE_NAME]).size).toBe(4);
        for (const name of CADASTRE_LOOKUP_QUEUE_JOBS) {
            expect(PUSH_QUEUE_JOBS.has(name)).toBe(false);
            expect(SOIL_QUEUE_JOBS.has(name)).toBe(false);
        }
    });

    it('enqueue ROUTES it there', () => {
        const q = code('src/app-layer/jobs/queue.ts');
        expect(q).toMatch(/CADASTRE_LOOKUP_QUEUE_JOBS\.has\(name\)\)\s*return getCadastreLookupQueue\(\)/);
        expect(q).toMatch(/export function getCadastreLookupQueue\(\)/);
        expect(q).toMatch(/__bullmq_cadastre_lookup_queue\.close\(\)/);
    });

    it(`a Worker CONSUMES it with concurrency ${CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT} — the in-flight bound`, () => {
        const w = code('scripts/worker.ts');
        const at = w.search(/new Worker\(\s*CADASTRE_LOOKUP_QUEUE_NAME/);
        expect(at).toBeGreaterThan(-1);
        const next = w.indexOf('new Worker(', at + 1);
        const block = w.slice(at, next === -1 ? undefined : next);
        const concurrency = /concurrency:\s*(\d+)/.exec(block);
        expect(concurrency).not.toBeNull();
        expect(Number(concurrency![1])).toBe(CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT);
    });

    it('the worker is CLOSED on shutdown', () => {
        expect(code('scripts/worker.ts')).toMatch(/cadastreLookupWorker\?\.close\(\)/);
    });

    it('the job is registered and runs once per enqueue', () => {
        expect(code('src/app-layer/jobs/executor-registry.ts')).toMatch(/register\('cadastre-lookup-index'/);
        expect(JOB_DEFAULTS['cadastre-lookup-index'].attempts).toBe(1);
    });

    it('the folder map is registered and RETRIED with a long backoff (#3333)', () => {
        // A walk cut short by the portal's 403 is the expected case; the retry
        // resumes, and the delay is what lets the portal's block lift.
        expect(code('src/app-layer/jobs/executor-registry.ts')).toMatch(/register\('cadastre-folder-map'/);
        const defaults = JOB_DEFAULTS['cadastre-folder-map'];
        expect(defaults.attempts).toBeGreaterThan(1);
        expect(defaults.backoff.type).toBe('exponential');
        expect(defaults.backoff.delay).toBeGreaterThanOrEqual(5 * 60 * 1000);
    });
});
