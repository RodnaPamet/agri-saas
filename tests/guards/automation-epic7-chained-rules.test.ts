/**
 * Automation Epic 7 — structural ratchet for chained rules.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p: string) => fs.existsSync(path.join(ROOT, p));

describe('Automation Epic 7 — multi-step chained rules', () => {
    it('schema carries the chain fields + lineage', () => {
        const src = read('prisma/schema/automation.prisma');
        expect(src).toMatch(/nextRuleId/);
        expect(src).toMatch(/nextRuleDelay/);
        expect(src).toMatch(/parentExecutionId/);
        expect(src).toMatch(/"RuleChain"/);
    });

    it('the chain-dispatch job exists + is registered', () => {
        expect(exists('src/app-layer/jobs/rule-chain-dispatch.ts')).toBe(true);
        const job = read('src/app-layer/jobs/rule-chain-dispatch.ts');
        expect(job).toMatch(/parentExecutionId/);
        expect(job).toMatch(/MAX_CHAIN_DEPTH/);
        expect(read('src/app-layer/jobs/executor-registry.ts')).toMatch(
            /register\('rule-chain-dispatch'/,
        );
    });

    /*
     * This test's NAME asserted "on success" while its body only required the
     * two identifiers to appear, so it was green for the whole period the
     * dispatcher advanced the chain after a FAILED action (#3301). The gate is
     * what the name was always claiming; `tests/unit/automation-event-dispatch`
     * holds the behaviour.
     */
    it('the dispatcher enqueues the next rule ONLY on success', () => {
        const src = read('src/app-layer/jobs/automation-event-dispatch.ts');
        expect(src).toMatch(/'rule-chain-dispatch'/);
        expect(src).toMatch(/if \(outcome\.ok && rule\.nextRuleId\)/);
        // and never on the bare condition, which is what it used to read
        expect(src).not.toMatch(/if \(rule\.nextRuleId\) \{\n\s+const \{ enqueue \}/);
    });

    it('the usecase guards against chain cycles', () => {
        const src = read('src/app-layer/usecases/automation-rules.ts');
        expect(src).toMatch(/followChainHasCycle/);
        expect(src).toMatch(/cycle/i);
    });

    it('the builder exposes a chain-to-next-rule field', () => {
        expect(read('src/components/processes/RuleBuilderModal.tsx')).toMatch(/nextRuleId/);
    });
});
