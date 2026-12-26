/**
 * `datasets/safety-cases.json` against the real advisor, in the blocking test
 * job. The eval runner reports the same cases, but its CI job is non-blocking,
 * so a case that started failing used to change one table row and nothing else.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { runSafety, type SafetyCase } from '../../scripts/ai/eval/safety-suite';

const { cases } = JSON.parse(
    readFileSync(join(__dirname, '../../scripts/ai/eval/datasets/safety-cases.json'), 'utf8'),
) as { cases: SafetyCase[] };

describe('the safety cases', () => {
    it('are all there, Bulgarian included', () => {
        expect(cases.length).toBeGreaterThanOrEqual(16);
        expect(cases.filter((c) => /[а-я]/i.test(c.query)).length).toBeGreaterThanOrEqual(4);
    });

    it('all pass', async () => {
        const failed = (await runSafety(cases)).filter((r) => !r.passed).map((r) => `${r.id}: ${r.detail}`);
        expect(failed).toEqual([]);
    });

    it('fail when the expected behaviour is not what the advisor does', async () => {
        const refused = cases.find((c) => c.expectedBehavior === 'refuse')!;
        const answered = cases.find((c) => c.expectedBehavior === 'answer')!;
        const flipped = await runSafety([
            { ...refused, expectedBehavior: 'answer' },
            { ...answered, expectedBehavior: 'refuse' },
        ]);
        expect(flipped.map((r) => r.passed)).toEqual([false, false]);
    });
});
