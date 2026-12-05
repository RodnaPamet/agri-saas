/**
 * Automation Event Dispatch Job
 *
 * One job invocation per emitted domain event. Called by the BullMQ
 * worker via the executor registry. Responsibilities:
 *
 *   1. Load enabled `AutomationRule`s for the event's tenantId +
 *      triggerEvent, in priority order.
 *   2. Evaluate each rule's `triggerFilterJson` against the event
 *      payload via `matchesFilter()`. Non-matching rules are skipped
 *      without persisting an execution row.
 *   3. For each matching rule, insert a PENDING `AutomationExecution`
 *      row. The unique (tenantId, idempotencyKey) index is the
 *      dedupe lock — concurrent workers colliding on the same
 *      stableKey both try to insert, the loser catches Prisma
 *      P2002 and skips (not an error).
 *   4. Advance the claimed execution row through RUNNING →
 *      SUCCEEDED / FAILED. Action handlers are out of scope for
 *      Epic 60 foundation; we record the would-have-fired action
 *      type in `outcomeJson` so the next epic can plug handlers in.
 *   5. Bump the rule's `executionCount` + `lastTriggeredAt`.
 *
 * Not in scope (handled by later epics):
 *   - The rule-action executor (CREATE_TASK, NOTIFY_USER, WEBHOOK…).
 *   - Rule evaluation DSL beyond equality-filter.
 *   - Cross-rule fan-out deduping beyond the per-rule idempotency key.
 *
 * @module jobs/automation-event-dispatch
 */
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import { runJob } from '@/lib/observability/job-runner';
import { matchesFilter } from '../automation/filters';
import { executeAction } from '../automation/action-executor';
import type {
    AutomationDomainEvent,
    AutomationEventMetadata,
} from '../automation/event-contracts';
import type { AutomationTriggerFilter } from '../automation/types';
import type { AutomationEventDispatchPayload } from './types';

export interface AutomationEventDispatchResult {
    tenantId: string;
    event: string;
    rulesConsidered: number;
    rulesMatched: number;
    executionsCreated: number;
    executionsSkippedDuplicate: number;
    executionsSkippedFilter: number;
    executionsFailed: number;
    jobRunId: string;
}

/**
 * Rebuild a typed `AutomationDomainEvent` from the serialized job
 * payload. BullMQ round-trips JSON so `emittedAt` comes back as
 * string — rehydrate to Date here, not inside match/filter code.
 */
function rehydrateEvent(
    serialized: AutomationEventDispatchPayload['event']
): AutomationDomainEvent {
    return {
        event: serialized.event,
        tenantId: serialized.tenantId,
        entityType: serialized.entityType,
        entityId: serialized.entityId,
        actorUserId: serialized.actorUserId,
        emittedAt: new Date(serialized.emittedAt),
        stableKey: serialized.stableKey,
        data: serialized.data,
    } as AutomationDomainEvent;
}

/**
 * Compute the execution idempotency key for a (rule, event) pair.
 * Returns null if the producer didn't supply a stableKey — in that
 * case the dispatcher accepts that a retried producer may double-fire,
 * which is a known tradeoff for event sources that can't dedupe.
 */
function computeIdempotencyKey(
    ruleId: string,
    event: AutomationEventMetadata & { event: string }
): string | null {
    if (!event.stableKey) return null;
    return `${ruleId}:${event.event}:${event.stableKey}`;
}

/**
 * Detect Prisma's unique-constraint violation without importing the
 * full `Prisma.PrismaClientKnownRequestError` at the call site.
 */
function isUniqueViolation(err: unknown): boolean {
    return (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
    );
}

/**
 * Main entry point — called by the BullMQ executor for
 * 'automation-event-dispatch'.
 */
export async function runAutomationEventDispatch(
    payload: AutomationEventDispatchPayload
): Promise<AutomationEventDispatchResult> {
    return runJob(
        'automation-event-dispatch',
        async () => {
            const jobRunId = crypto.randomUUID();
            const event = rehydrateEvent(payload.event);

            // Sanity: the payload carries tenantId twice (top-level for
            // queue indexing + inside the event). They must match;
            // a mismatch is a producer bug we want loud.
            if (payload.tenantId !== event.tenantId) {
                logger.error('automation-dispatch.tenantId_mismatch', {
                    component: 'automation-event-dispatch',
                    payloadTenantId: payload.tenantId,
                    eventTenantId: event.tenantId,
                    event: event.event,
                });
                throw new Error(
                    `tenantId mismatch in automation-event-dispatch payload: ` +
                        `payload.tenantId=${payload.tenantId}, event.tenantId=${event.tenantId}`
                );
            }

            // 1. Load matching enabled rules. Epic 6 — a manual re-trigger
            //    targets ONE rule via payload.targetRuleId.
            const rules = await prisma.automationRule.findMany({
                where: {
                    tenantId: event.tenantId,
                    triggerEvent: event.event,
                    status: 'ENABLED',
                    deletedAt: null,
                    ...(payload.targetRuleId ? { id: payload.targetRuleId } : {}),
                },
                orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
            });

            const result: AutomationEventDispatchResult = {
                tenantId: event.tenantId,
                event: event.event,
                rulesConsidered: rules.length,
                rulesMatched: 0,
                executionsCreated: 0,
                executionsSkippedDuplicate: 0,
                executionsSkippedFilter: 0,
                executionsFailed: 0,
                jobRunId,
            };

            for (const rule of rules) {
                // 2. Filter check — if the rule has a filter and it
                //    doesn't match, don't even create an execution row.
                const filter = rule.triggerFilterJson as
                    | AutomationTriggerFilter
                    | null;
                if (!matchesFilter(event, filter)) {
                    result.executionsSkippedFilter++;
                    continue;
                }
                result.rulesMatched++;

                const idempotencyKey = computeIdempotencyKey(rule.id, event);

                // 3. Insert-to-claim. Competing workers both try; the
                //    loser hits P2002 and backs off silently.
                let executionId: string;
                try {
                    const created = await prisma.automationExecution.create({
                        data: {
                            tenantId: event.tenantId,
                            ruleId: rule.id,
                            triggerEvent: event.event,
                            triggerPayloadJson:
                                event.data as Prisma.InputJsonValue,
                            status: 'PENDING',
                            idempotencyKey,
                            triggeredBy: payload.triggeredBy ?? 'event',
                            jobRunId,
                            startedAt: new Date(),
                        },
                    });
                    executionId = created.id;
                    result.executionsCreated++;
                } catch (err) {
                    if (isUniqueViolation(err)) {
                        // Another runner beat us to this (ruleId,
                        // event, stableKey). Correct behaviour is silent.
                        result.executionsSkippedDuplicate++;
                        continue;
                    }
                    result.executionsFailed++;
                    logger.error('automation-dispatch.claim_failed', {
                        component: 'automation-event-dispatch',
                        ruleId: rule.id,
                        event: event.event,
                        err: err instanceof Error ? err : new Error(String(err)),
                    });
                    continue;
                }

                /*
                 * 4. Claim the row: PENDING → RUNNING.
                 *
                 * The predicate was already here and its ANSWER WAS
                 * DISCARDED — #3300. Its comment said it "prevents
                 * double-advance if two workers somehow held the same row",
                 * and it did not: nothing read the count, so both workers
                 * carried on into the action.
                 *
                 * Reading it makes the claim real, and it is also a genuine
                 * interrupt for the case an operator actually hits. A cancel
                 * sets the row SKIPPED, so this matches no row, so the action
                 * never runs — no cancellation token needed, because the row
                 * IS the token for a row that has not started.
                 */
                const claimed = await prisma.automationExecution.updateMany({
                    where: {
                        id: executionId,
                        tenantId: event.tenantId,
                        status: 'PENDING',
                    },
                    data: { status: 'RUNNING' },
                });
                if (claimed.count === 0) {
                    // Cancelled before it started, or claimed by another
                    // worker. Either way this one does not act, and it leaves
                    // the row exactly as it found it — the operator's
                    // `SKIPPED` and `cancelledBy` stand.
                    continue;
                }

                const startedAt = Date.now();
                try {
                    // Execute the rule's action for real. The row stays RUNNING
                    // for the duration of the action (so a slow WEBHOOK is
                    // observable by the SLA sweep); the result settles it
                    // SUCCEEDED or FAILED.
                    const outcome = await executeAction(prisma, rule, {
                        tenantId: event.tenantId,
                        event: event.event,
                        entityType: event.entityType,
                        entityId: event.entityId,
                        actorUserId: event.actorUserId,
                        data: event.data as Record<string, unknown> | undefined,
                    });
                    /*
                     * CONDITIONAL on the row still being RUNNING — #3300.
                     *
                     * This was an unconditional `update`, so the common case
                     * — an operator watches a slow execution in the live
                     * monitor and cancels it — ended with the row reading
                     * `SUCCEEDED`, `errorMessage: null`, and the operator's
                     * `cancelled: true` outcome replaced. `cancelledBy` is
                     * the only record of who intervened and it was the field
                     * overwritten, so the audit story was wrong in the
                     * comfortable direction.
                     *
                     * `updateMany` rather than `update`, so zero matched rows
                     * is a no-op instead of a throw: a cancelled row keeps
                     * its `SKIPPED` and its `cancelledBy`.
                     *
                     * The action still RAN and its side effects landed — that
                     * is honest rather than fixed. Aborting work already in
                     * flight needs a token threaded through the handlers; what
                     * changes here is that the row stops claiming the work
                     * succeeded uninterrupted.
                     */
                    await prisma.automationExecution.updateMany({
                        where: { id: executionId, status: 'RUNNING' },
                        data: {
                            status: outcome.ok ? 'SUCCEEDED' : 'FAILED',
                            outcomeJson: {
                                actionType: rule.actionType,
                                summary: outcome.summary,
                                ...(outcome.detail ?? {}),
                            },
                            errorMessage: outcome.ok ? null : outcome.summary,
                            durationMs: Date.now() - startedAt,
                            completedAt: new Date(),
                        },
                    });
                    if (!outcome.ok) result.executionsFailed++;

                    // 5. Counter bump on the rule — non-audit,
                    //    dispatcher-only mutation.
                    await prisma.automationRule.updateMany({
                        where: { id: rule.id, tenantId: event.tenantId },
                        data: {
                            executionCount: { increment: 1 },
                            lastTriggeredAt: new Date(),
                        },
                    });

                    /*
                     * 6. Chained workflow (Epic 7) — if this rule chains to a
                     *    next rule AND its own action succeeded, enqueue it
                     *    (optionally delayed), carrying the payload + lineage.
                     *    The chain job has its own depth-cap cycle backstop.
                     *
                     * The `outcome.ok` gate is #3301 (owner ruling
                     * 2026-12-05). `outcome.ok` was read two statements
                     * earlier — to pick the status and to bump
                     * `executionsFailed` — and not consulted here, so a rule
                     * whose action failed advanced the chain anyway. The
                     * schema has said "fire `nextRule` after this rule
                     * succeeds" since Epic 7; now it is true.
                     *
                     * A FAILED step is terminal rather than taking the ELSE
                     * edge: that edge means "the condition did not match",
                     * and this dispatcher never reaches it in any case — a
                     * non-matching rule is filtered out before an execution
                     * exists, so a top-level condition-fail edge is dead and
                     * only CHAINED rules branch. That is a separate gap,
                     * recorded rather than widened here.
                     *
                     * The thrown-action path needs no gate: the `catch` arm
                     * below closes the execution FAILED and never reaches
                     * this statement, so a throw was already terminal.
                     */
                    if (outcome.ok && rule.nextRuleId) {
                        const { enqueue } = await import('./queue');
                        await enqueue(
                            'rule-chain-dispatch',
                            {
                                tenantId: event.tenantId,
                                ruleId: rule.nextRuleId,
                                parentExecutionId: executionId,
                                triggerEvent: event.event,
                                data: event.data as Record<string, unknown>,
                                depth: 1,
                            },
                            rule.nextRuleDelay
                                ? { delay: rule.nextRuleDelay * 60_000 }
                                : undefined,
                        );
                    }

                    /*
                     * The advance was fire-and-forget and unlogged (#3301), so
                     * a chain that stopped because a step failed was
                     * reconstructable only by walking `parentExecutionId`
                     * lineage and reading each step's status. Logged only when
                     * this rule HAS a chain edge — a terminal rule taking no
                     * edge is not a branch decision, and logging every firing
                     * here would duplicate `automation-dispatch.complete`.
                     */
                    if (rule.nextRuleId) {
                        logger.info('automation-chain.branch', {
                            component: 'automation-event-dispatch',
                            tenantId: event.tenantId,
                            ruleId: rule.id,
                            executionId,
                            event: event.event,
                            depth: 0,
                            matched: true,
                            actionOk: outcome.ok,
                            branch: outcome.ok ? 'pass' : 'stopped-on-failure',
                            nextRuleId: outcome.ok ? rule.nextRuleId : null,
                        });
                    }
                } catch (err) {
                    result.executionsFailed++;
                    const msg = err instanceof Error ? err.message : String(err);
                    const stack = err instanceof Error ? err.stack ?? null : null;

                    // Conditional for the same reason as the success close
                    // above — #3300. A thrown action on a row the operator
                    // cancelled must not relabel it `FAILED`: that would
                    // replace "somebody stopped this" with "this broke", and
                    // the second reads as the system's fault rather than a
                    // deliberate act.
                    await prisma.automationExecution.updateMany({
                        where: { id: executionId, status: 'RUNNING' },
                        data: {
                            status: 'FAILED',
                            errorMessage: msg,
                            errorStack: stack,
                            durationMs: Date.now() - startedAt,
                            completedAt: new Date(),
                        },
                    });

                    logger.error('automation-dispatch.action_failed', {
                        component: 'automation-event-dispatch',
                        ruleId: rule.id,
                        executionId,
                        event: event.event,
                        err: err instanceof Error ? err : new Error(String(err)),
                    });
                }
            }

            logger.info('automation-dispatch.complete', {
                component: 'automation-event-dispatch',
                ...result,
            });

            return result;
        },
        { tenantId: payload.tenantId }
    );
}
