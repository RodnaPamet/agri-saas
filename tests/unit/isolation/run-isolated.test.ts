/**
 * The process boundary around the synchronous parsers, executed.
 *
 * Each bound is tripped by a program that would run for ever or grow for ever,
 * while a timer on THIS thread keeps firing. That timer is the property: a
 * parser on the main thread would stop it.
 */
import { withHeavyDecodeSlot, HEAVY_DECODE_SLOTS } from '@/lib/isolation/decode-slots';
import { existsSync, readFileSync } from 'node:fs';
import { EXIT_OVER_LIMIT, runIsolated, type IsolatedParser } from '@/lib/isolation/run-isolated';

const base: Omit<IsolatedParser, 'program'> = {
    limits: { max: 10 },
    heapMb: 64,
    timeoutMs: 20_000,
    maxOutputBytes: 1024 * 1024,
};

/** Run `work` and report the longest gap between ticks of a 10 ms timer. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
    }, 10);
    try {
        await work();
        await new Promise((r) => setTimeout(r, 30));
    } finally {
        clearInterval(timer);
    }
    return worst;
}

describe('runIsolated', () => {
    it('returns what the program answers, and gives it an empty environment', async () => {
        const out = await runIsolated(Buffer.from('abc'), {
            ...base,
            program: `
                const input = await readInput();
                respond(JSON.stringify({ input: input.toString(), env: Object.keys(process.env), max: limits.max }));`,
        });
        expect(out.kind).toBe('ok');
        const answer = JSON.parse((out as { output: Buffer }).output.toString());
        // macOS writes this one into every process it starts; nobody passed it.
        const env = (answer.env as string[]).filter((name) => !(process.platform === 'darwin' && name === '__CF_USER_TEXT_ENCODING'));
        expect({ ...answer, env }).toEqual({ input: 'abc', env: [], max: 10 });
        // The control: this process does have an environment to leak.
        expect(Object.keys(process.env).length).toBeGreaterThan(0);
    });

    it('kills a program that never finishes, without stalling this process', async () => {
        let outcome: unknown;
        const stall = await longestStall(async () => {
            outcome = await runIsolated(Buffer.alloc(0), { ...base, timeoutMs: 700, program: 'for (;;) {}' });
        });
        expect(outcome).toEqual({ kind: 'over-limit', bound: 'time' });
        expect(stall).toBeLessThan(500);
    });

    it('survives a program that exhausts its heap in one large step', async () => {
        const outcome = await runIsolated(Buffer.alloc(0), {
            ...base,
            program: `const keep = []; for (;;) keep.push('x'.repeat(1e6).split(''));`,
        });
        expect(outcome).toEqual({ kind: 'over-limit', bound: 'memory' });
    });

    it('stops reading an answer that is larger than allowed', async () => {
        const outcome = await runIsolated(Buffer.alloc(0), {
            ...base,
            program: 'respond(Buffer.alloc(8 * 1024 * 1024));',
        });
        expect(outcome).toEqual({ kind: 'over-limit', bound: 'work' });
    });

    it('tells the program\'s own two refusals apart', async () => {
        await expect(runIsolated(Buffer.alloc(0), { ...base, program: 'overLimit();' }))
            .resolves.toEqual({ kind: 'over-limit', bound: 'work' });
        await expect(runIsolated(Buffer.alloc(0), { ...base, program: 'unreadable(new Error("bad header"));' }))
            .resolves.toEqual({ kind: 'unreadable', detail: 'bad header' });
        expect(EXIT_OVER_LIMIT).toBeGreaterThan(13);
    });

    it('REJECTS when the program itself is broken — our fault is never the file\'s', async () => {
        await expect(runIsolated(Buffer.alloc(0), { ...base, program: 'load("no-such-package");' }))
            .rejects.toThrow(/isolated parser failed to run/);
    });
});

const OOM_SCORE = '/proc/self/oom_score_adj';

(existsSync(OOM_SCORE) ? describe : describe.skip)('when the container runs out of memory', () => {
    it('the child is the process the kernel would choose, not this one', async () => {
        const out = await runIsolated(Buffer.alloc(0), {
            ...base,
            program: `respond(process.getBuiltinModule('node:fs').readFileSync('${OOM_SCORE}'));`,
        });
        expect((out as { output: Buffer }).output.toString().trim()).toBe('1000');
        // The control: this process did not start with that score.
        expect(readFileSync(OOM_SCORE, 'utf8').trim()).not.toBe('1000');
    });
});

describe('withHeavyDecodeSlot', () => {
    it('never runs more than its slots at once, runs everything, and frees a slot on failure', async () => {
        let now = 0;
        let peak = 0;
        const order: number[] = [];
        const results = await Promise.allSettled(
            Array.from({ length: 8 }, (_, i) =>
                withHeavyDecodeSlot(async () => {
                    now += 1;
                    peak = Math.max(peak, now);
                    order.push(i);
                    await new Promise((r) => setTimeout(r, 5));
                    now -= 1;
                    if (i === 1) throw new Error('decoder failed');
                    return i;
                }),
            ),
        );
        expect(peak).toBe(HEAVY_DECODE_SLOTS);
        expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(7);
        // And the pool is whole afterwards.
        await expect(withHeavyDecodeSlot(async () => 'free')).resolves.toBe('free');
    });
});
