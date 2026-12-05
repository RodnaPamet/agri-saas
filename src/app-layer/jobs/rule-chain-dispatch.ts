/**
 * Rule chain dispatch job (Automation Epic 7).
 *
 * Fires the next rule in a chain: creates a linked execution (carrying
 * `parentExecutionId` lineage), records the outcome, and — if that rule
 * itself chains onward — enqueues the next step after its delay.
 *
 * Cycle backstop: `depth` is capped (a rule mis-configured into a loop
 * despite the create-time DFS guard can't run forever). Each link executes its
 * action for real via `executeAction`, consistent with automation-event-dispatch.
 */
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import type { JobRunResult, RuleChainDispatchPayload } from './types';
import { executeAction } from '../automation/action-executor';
import { matchesFilter } from '../automation/filters';

const MAX_CHAIN_DEPTH = 10;

export async function runRuleChainDispatch(
    payload: RuleChainDispatchPayload,
): Promise<{ result: JobRunResult; executionId: string | null }> {
    return runJob('rule-chain-dispatch', async () => {
        const startedAt = new Date().toISOString();
        const startMs = performance.now();
        const { tenantId, ruleId, parentExecutionId, triggerEvent, data, depth } = payload;

        let executionId: string | null = null;
        let chained = false;

        if (depth <= MAX_CHAIN_DEPTH) {
            const rule = await prisma.automationRule.findFirst({
                where: { id: ruleId, tenantId, status: 'ENABLED', deletedAt: null },
            });

            if (rule) {
                const actionStart = Date.now();
                // PR-F — the chained rule's own filter decides WHICH edge.
                // Matches → run the action; doesn't match → skip it and take
                // elseRuleId. This makes the canvas condition-pass/fail edges
                // real. Whether the PASS edge is then followed depends on the
                // action's outcome too — see the branch decision below (#3301).
                const filterEvent = {
                    event: triggerEvent,
                    tenantId,
                    data,
                } as unknown as Parameters<typeof matchesFilter>[0];
                const matched = matchesFilter(
                    filterEvent,
                    rule.triggerFilterJson as Parameters<typeof matchesFilter>[1],
                );

                const outcome = matched
                    ? await executeAction(prisma, rule, {
                          tenantId,
                          event: triggerEvent,
                          data: { ...data, __parentExecutionId: parentExecutionId },
                      })
                    : { ok: true, summary: 'Condition not met — took the else branch' };

                const status = !matched ? 'SKIPPED' : outcome.ok ? 'SUCCEEDED' : 'FAILED';

                /*
                 * Branch onward. The chain is SUCCESS-GATED (#3301, owner
                 * ruling 2026-12-05):
                 *
                 *   matched && ok   → nextRuleId   (the pass edge)
                 *   matched && !ok  → STOP         (a failed step is terminal)
                 *   !matched        → elseRuleId   (the condition-fail edge)
                 *
                 * The schema has promised "fire `nextRule` after this rule
                 * succeeds" since Epic 7 and this read the FILTER verdict, so
                 * a rule whose condition matched and whose webhook answered
                 * 500 took the pass edge exactly as if it had worked — the
                 * next step then assumes a notification somebody never got.
                 *
                 * Stopping is the safe direction: a chain that halts leaves a
                 * FAILED execution for an operator to find, while one that
                 * advances leaves a plausible-looking SUCCEEDED trail behind
                 * work that did not happen.
                 *
                 * The ELSE edge keeps meaning what the canvas draws it to
                 * mean — the condition did not match — rather than absorbing
                 * failure as well. A rule cannot tell "the condition was
                 * false" from "the action broke" if both arrive on one edge.
                 */
                const branchRuleId = !matched
                    ? rule.elseRuleId
                    : outcome.ok
                      ? rule.nextRuleId
                      : null;
                const branchTaken = !matched
                    ? 'else'
                    : outcome.ok
                      ? 'pass'
                      : 'stopped-on-failure';
                const exec = await prisma.automationExecution.create({
                    data: {
                        tenantId,
                        ruleId: rule.id,
                        triggerEvent,
                        triggerPayloadJson: data as never,
                        status,
                        triggeredBy: 'chain',
                        parentExecutionId,
                        errorMessage: !matched || outcome.ok ? null : outcome.summary,
                        outcomeJson: {
                            actionType: rule.actionType,
                            summary: outcome.summary,
                            chainDepth: depth,
                            branch: branchTaken,
                            ...(matched ? outcome.detail ?? {} : {}),
                        },
                        durationMs: Date.now() - actionStart,
                        startedAt: new Date(),
                        completedAt: new Date(),
                    },
                });
                executionId = exec.id;

                if (matched) {
                    await prisma.automationRule.updateMany({
                        where: { id: rule.id, tenantId },
                        data: { executionCount: { increment: 1 }, lastTriggeredAt: new Date() },
                    });
                }

                /*
                 * The advance was fire-and-forget and unlogged (#3301), so a
                 * chain that stopped because a step failed was reconstructable
                 * only by walking `parentExecutionId` lineage and reading each
                 * step's status. `stopped-on-failure` is the state that most
                 * needs saying: nothing downstream runs and no row records the
                 * decision not to run it.
                 */
                logger.info('automation-chain.branch', {
                    component: 'rule-chain-dispatch',
                    tenantId,
                    ruleId: rule.id,
                    executionId: exec.id,
                    parentExecutionId,
                    event: triggerEvent,
                    depth,
                    matched,
                    actionOk: outcome.ok,
                    branch: branchTaken,
                    nextRuleId: branchRuleId,
                });

                if (branchRuleId) {
                    chained = true;
                    const { enqueue } = await import('./queue');
                    await enqueue(
                        'rule-chain-dispatch',
                        {
                            tenantId,
                            ruleId: branchRuleId,
                            parentExecutionId: exec.id,
                            triggerEvent,
                            data,
                            depth: depth + 1,
                        },
                        branchTaken === 'pass' && rule.nextRuleDelay
                            ? { delay: rule.nextRuleDelay * 60_000 }
                            : undefined,
                    );
                }
            }
        }

        const result: JobRunResult = {
            jobName: 'rule-chain-dispatch',
            jobRunId: crypto.randomUUID(),
            success: true,
            startedAt,
            completedAt: new Date().toISOString(),
            durationMs: Math.round(performance.now() - startMs),
            itemsScanned: 1,
            itemsActioned: executionId ? 1 : 0,
            itemsSkipped: executionId ? 0 : 1,
            details: { ruleId, depth, chained, capped: depth > MAX_CHAIN_DEPTH },
        };
        return { result, executionId };
    });
}
