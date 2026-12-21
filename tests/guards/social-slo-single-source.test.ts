/**
 * P11.2 — the social SLO numbers, the alerts that read them, and the worker's
 * error reporting cannot drift apart.
 *
 * ## Three ways this goes quietly wrong
 *
 * 1. **The doc states one threshold while the code enforces another.**
 *    `docs/slos.md` SLO 8 is what a person reads, and P11.8's rollback acts on
 *    `SOCIAL_SLO`. If the two disagree, an operator explains a rollback with
 *    the wrong number. So the doc's numbers are DERIVED from the constant.
 * 2. **An alert reads a field the capability no longer emits.** A GCP JSON-path
 *    check whose path matches nothing fails forever. A check whose passing
 *    states cover every state the field can hold never fails at all. Both read
 *    as a deployed alert. So each monitor's path is walked against a real
 *    capability object, and each passing set is compared to the readyz
 *    schema's enum in both directions: every passing state must exist, and at
 *    least one state must NOT pass.
 * 3. **The worker stops reporting to Sentry.** It never did until P11.2.
 *    `runJob` called `captureError`, and `captureError` returns early in a
 *    process that never ran `initSentry`. A green web tier hid that for as long
 *    as Sentry had been wired. So the worker's init, flush, and per-queue
 *    final-failure reporting are pinned. The `failed` handlers form a DERIVED
 *    population, so a fifth queue is covered the day it is added.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { SOCIAL_SLO } from '@/lib/slo/social-slo';
import { socialSloCapability } from '@/lib/slo/social-slo-capability';
import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ── 1. the doc ─────────────────────────────────────────────────────────

/** The SLO 8 section only: a number elsewhere in the file proves nothing. */
export function slo8Section(doc: string): string {
    const start = doc.indexOf('## SLO 8:');
    if (start < 0) return '';
    const end = doc.indexOf('\n## ', start + 1);
    return doc.slice(start, end < 0 ? undefined : end);
}

/** Every phrase the doc must contain, derived from the constant. */
export function requiredPhrases(slo: { [K in keyof typeof SOCIAL_SLO]: number }): string[] {
    return [
        `${slo.deliveryP95MaxMs} ms`,
        `${slo.noticeMaxAgeMinutes} min`,
        `${slo.apiErrorRateMax * 100}%`,
        `${slo.redisMemoryHighRatio * 100}%`,
        `${slo.windowMinutes} min`,
        `**${slo.minDeliverySamples}** deliveries`,
        `**${slo.minApiRequests}** responses`,
    ];
}

// ── 2. the alerts ──────────────────────────────────────────────────────

interface Monitor {
    name: string;
    expect: { json_path: string; passing_states: string[]; status_classes: string[] };
}

const PREFIX = '$.capabilities.socialSlo.';

export function walk(obj: unknown, dotted: string): unknown {
    return dotted.split('.').reduce<unknown>(
        (o, k) => (o && typeof o === 'object' && k in (o as object) ? (o as Record<string, unknown>)[k] : undefined),
        obj,
    );
}

/** The enum the readyz schema declares for a field, or null. */
export function schemaEnum(spec: unknown, dotted: string): string[] | null {
    let node = walk(spec, 'components.schemas.ReadinessReport.properties.capabilities.properties.socialSlo');
    for (const k of dotted.split('.')) {
        node = walk(node, `properties.${k}`);
    }
    const e = walk(node, 'enum');
    return Array.isArray(e) ? (e as string[]) : null;
}

// ── 3. the worker ──────────────────────────────────────────────────────

/** Each `<x>.on('failed', …)` handler body in the worker, comments blanked. */
export function failedHandlers(src: string): string[] {
    const code = blankNonCode(src);
    const out: string[] = [];
    const re = /\.on\('failed',\s*\([^)]*\)\s*=>\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(code))) {
        let depth = 1;
        let i = m.index + m[0].length;
        for (; i < code.length && depth > 0; i++) {
            if (code[i] === '{') depth++;
            else if (code[i] === '}') depth--;
        }
        out.push(code.slice(m.index, i));
    }
    return out;
}

describe('social SLO — one source of truth', () => {
    const doc = slo8Section(read('docs/slos.md'));

    it('docs/slos.md SLO 8 states every threshold the code enforces', () => {
        expect(doc.length).toBeGreaterThan(500);
        const missing = requiredPhrases(SOCIAL_SLO).filter((p) => !doc.includes(p));
        expect(missing).toEqual([]);
    });

    it('control: a different constant would be reported missing', () => {
        const drifted = { ...SOCIAL_SLO, deliveryP95MaxMs: 1_500, minApiRequests: 51 };
        const missing = requiredPhrases(drifted).filter((p) => !doc.includes(p));
        expect(missing).toEqual(['1500 ms', '**51** responses']);
    });
});

describe('infra/alerts/social-slo.yml reads fields the capability emits', () => {
    const spec = JSON.parse(read('src/generated/openapi.json'));
    const monitors = (yaml.load(read('infra/alerts/social-slo.yml')) as { monitors: Monitor[] }).monitors;
    let emitted: unknown;

    beforeAll(async () => {
        // Nothing readable: every signal reports `unknown`, which still emits
        // every field. That is the SHAPE, which is what a JSON path addresses.
        emitted = await socialSloCapability(null, null);
    });

    it('has the two monitors P11.2 deploys (floor, so an empty file cannot pass)', () => {
        console.log(`[social-slo-alerts] monitors=${monitors.length}`);
        expect(monitors.map((m) => m.name).sort()).toEqual([
            'agrent-social-moderation-queue',
            'agrent-social-redis-memory',
        ]);
    });

    it.each(['agrent-social-moderation-queue', 'agrent-social-redis-memory'])(
        '%s: path resolves, passing states exist, and at least one state fails',
        (name) => {
            const m = monitors.find((x) => x.name === name)!;
            expect(m.expect.json_path.startsWith(PREFIX)).toBe(true);
            const dotted = m.expect.json_path.slice(PREFIX.length);

            expect(walk(emitted, dotted)).toEqual(expect.any(String));

            const values = schemaEnum(spec, dotted);
            expect(values).not.toBeNull();
            expect(m.expect.passing_states.filter((s) => !values!.includes(s))).toEqual([]);
            const failing = values!.filter((s) => !m.expect.passing_states.includes(s));
            expect(failing.length).toBeGreaterThan(0);

            // A 503 carries the same body; see the file's own header.
            expect(m.expect.status_classes).toEqual(expect.arrayContaining(['2xx', '5xx']));
        },
    );

    it('control: a renamed field is caught by the path walk and the schema lookup', () => {
        expect(walk(emitted, 'moderationQueue.status')).toBeUndefined();
        expect(schemaEnum(spec, 'moderationQueue.status')).toBeNull();
    });
});

describe('the worker and scheduler report to Sentry', () => {
    const worker = blankNonCode(read('scripts/worker.ts'));
    const scheduler = blankNonCode(read('scripts/scheduler.ts'));

    it('the worker initialises Sentry as `worker` and flushes it on shutdown', () => {
        expect(worker).toMatch(/initSentry\('worker'\)/);
        expect(worker).toMatch(/await shutdownSentry\(\)/);
    });

    it('the scheduler reports and flushes a fatal failure', () => {
        expect(scheduler).toMatch(/initSentry\('scheduler'\)/);
        expect(scheduler).toMatch(/captureError\(/);
        expect(scheduler).toMatch(/await shutdownSentry\(\)/);
    });

    it('every queue\'s `failed` handler reports the final failure', () => {
        const handlers = failedHandlers(read('scripts/worker.ts'));
        console.log(`[social-slo-worker] failed-handlers=${handlers.length}`);
        expect(handlers.length).toBeGreaterThanOrEqual(4);
        const silent = handlers.filter((h) => !/reportFinalFailure\(/.test(h));
        expect(silent).toEqual([]);
    });

    it('control: the extractor finds a handler and sees one that does not report', () => {
        const synthetic = `
            q.on('failed', (job, error) => { log.error({ job }); });
            r.on('failed', (job, error) => { reportFinalFailure('r', job, error); });
        `;
        const hs = failedHandlers(synthetic);
        expect(hs).toHaveLength(2);
        expect(hs.filter((h) => !/reportFinalFailure\(/.test(h))).toHaveLength(1);
    });
});
