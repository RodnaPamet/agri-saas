/**
 * Automation execution usecases (Workflow Automation Epic 6).
 *
 * The GRC-critical audit trail: a paginated, PII-scrubbed history of every
 * rule firing, plus a manual re-trigger that replays a rule through the
 * dispatcher as a fresh execution.
 */
import { RequestContext } from '../types';
import {
    AutomationRuleRepository,
    AutomationExecutionRepository,
    assertCanReadAutomationHistory,
    assertCanExecuteAutomation,
    matchesFilter,
} from '../automation';
import { notFound, badRequest, codedBadRequest } from '@/lib/errors/types';
import { runInTenantContext } from '@/lib/db-context';
import { enqueue } from '../jobs/queue';
import type { AutomationExecutionStatus } from '@prisma/client';

/**
 * Payload keys never returned to the client — a defence-in-depth blocklist
 * over the snapshotted trigger payload (which is producer-shaped and could
 * carry sensitive free text). Matching is case-insensitive substring.
 */
const PII_BLOCKLIST = ['email', 'password', 'secret', 'token', 'ssn', 'apikey', 'api_key'];

/**
 * EXPORTED since #3298 — one implementation, applied at every exit.
 *
 * The blocklist was declared here and applied by `listRuleExecutions` alone,
 * while two siblings in this module returned the same bytes raw: a client
 * could ask a different route for the unscrubbed copy. Neither sits behind a
 * higher privilege bar — `canWrite` for those two against `canRead ||
 * canAudit` for the scrubbed feed — so this was not a privilege boundary at
 * all. The control was simply absent on two of the three paths the payload
 * can leave by, which gives a false reading of the surface: the spec had to
 * say "redacted here, verbatim there".
 */
export function scrubPayload(payload: unknown): Record<string, unknown> {
    if (!payload || typeof payload !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
        const lower = k.toLowerCase();
        out[k] = PII_BLOCKLIST.some((b) => lower.includes(b)) ? '[redacted]' : v;
    }
    return out;
}

export async function listRuleExecutions(
    ctx: RequestContext,
    ruleId: string,
    opts: { limit?: number; cursor?: string; status?: AutomationExecutionStatus } = {},
) {
    assertCanReadAutomationHistory(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { items, nextCursor } = await AutomationExecutionRepository.listForRulePaginated(
            db,
            ctx,
            ruleId,
            opts,
        );
        return {
            items: items.map((e) => ({
                id: e.id,
                ruleId: e.ruleId,
                triggerEvent: e.triggerEvent,
                status: e.status,
                triggeredBy: e.triggeredBy,
                durationMs: e.durationMs,
                errorMessage: e.errorMessage,
                outcome: e.outcomeJson,
                triggerPayload: scrubPayload(e.triggerPayloadJson),
                createdAt: e.createdAt,
                completedAt: e.completedAt,
            })),
            nextCursor,
        };
    });
}

/**
 * Live monitor feed (Epic 10): in-flight (RUNNING) executions + a recent
 * activity tail across all rules, for the operator console.
 */
export async function listLiveExecutions(ctx: RequestContext) {
    assertCanReadAutomationHistory(ctx);
    return runInTenantContext(ctx, async (db) => {
        const [running, recent] = await Promise.all([
            db.automationExecution.findMany({
                where: { tenantId: ctx.tenantId, status: 'RUNNING' },
                orderBy: { createdAt: 'desc' },
                take: 100,
                include: { rule: { select: { name: true } } },
            }),
            db.automationExecution.findMany({
                where: { tenantId: ctx.tenantId },
                orderBy: { createdAt: 'desc' },
                take: 50,
                include: { rule: { select: { name: true } } },
            }),
        ]);
        const shape = (e: (typeof recent)[number]) => ({
            id: e.id,
            ruleId: e.ruleId,
            ruleName: e.rule?.name ?? '(deleted rule)',
            triggerEvent: e.triggerEvent,
            status: e.status,
            triggeredBy: e.triggeredBy,
            createdAt: e.createdAt,
        });
        return { running: running.map(shape), recent: recent.map(shape) };
    });
}

/**
 * ONE refusal for "this execution is not in flight", raised from both arms
 * that find it so — the pre-check, and the row that vanished between the
 * check and the update.
 *
 * CODED, which is also what takes it off `no-server-authored-user-copy`'s
 * count: the sentence is English developer prose, and that ratchet exists
 * because a message thrown from `src/app-layer` reaches a Bulgarian operator
 * verbatim — the web preserves it on `ApiClientError` and the iOS app renders
 * the raw envelope. A code lets the server translate it (#1677).
 *
 * The gate caught this as a REGRESSION rather than as pre-existing debt: the
 * second site took the count from 255 to 256, which is the ratchet working as
 * designed. Coding both takes it to 254.
 */
const notInFlight = () =>
    codedBadRequest(
        'EXECUTION_NOT_IN_FLIGHT',
        'Only a pending or running execution can be cancelled.',
    );

/**
 * Operator interrupt (Epic 10): cancel an in-flight execution by marking it
 * SKIPPED. Only PENDING/RUNNING executions can be cancelled.
 */
export async function cancelExecution(ctx: RequestContext, executionId: string) {
    assertCanExecuteAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        const exec = await AutomationExecutionRepository.getById(db, ctx, executionId);
        if (!exec) throw notFound('Execution not found');
        if (exec.status !== 'RUNNING' && exec.status !== 'PENDING') {
            throw notInFlight();
        }
        const updated = await AutomationExecutionRepository.recordCompletion(
            db, ctx, executionId, {
                status: 'SKIPPED',
                outcome: { cancelled: true, cancelledBy: ctx.userId },
                errorMessage: 'Cancelled by operator',
            },
        );

        if (!updated) {
            /*
             * `recordCompletion` returns null when the row is gone — it
             * re-reads before updating. The pre-check above found this
             * execution RUNNING or PENDING, so a null here means it was
             * deleted between the two reads.
             *
             * The same refusal as the pre-check, because the same thing is
             * true: it is no longer in flight. Previously this fell through
             * and the route answered `200` with a `null` body, which is the
             * class #3297 owns across these routes — this one is forced here
             * by shaping the response, and a 200 whose body is `null` is not
             * a shape a client can act on.
             */
            throw notInFlight();
        }

        /*
         * SHAPED, not the row — #3298.
         *
         * `recordCompletion` is a `db.automationExecution.update()`, so
         * returning it handed back the whole record: `triggerPayloadJson`
         * unscrubbed, and `errorStack`, which the history feed deliberately
         * omits and which is the one field on this model carrying file paths
         * and internals.
         *
         * A monitor needs to know the cancellation took and when. These three
         * fields are that, and nothing else on the row is the client's
         * business.
         */
        return {
            id: updated.id,
            status: updated.status,
            completedAt: updated.completedAt,
        };
    });
}

/**
 * Dry run (Epic 10): evaluate a rule's filter against a sample payload
 * WITHOUT creating an execution or firing the action. Returns whether the
 * rule would match. Defaults the sample to the rule's most recent payload.
 */
export async function dryRunRule(
    ctx: RequestContext,
    ruleId: string,
    sampleData?: Record<string, unknown>,
) {
    assertCanExecuteAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.getById(db, ctx, ruleId);
        if (!rule) throw notFound('Automation rule not found');
        const recent = await AutomationExecutionRepository.listForRule(db, ctx, ruleId, 1);

        /*
         * The FALLBACK is somebody else's bytes, so it is scrubbed on the way
         * out — #3298. A dry run with no body echoed the rule's most recent
         * REAL trigger payload verbatim, which is the leak: the caller never
         * supplied it and the scrubbed feed next door refuses to show it.
         *
         * Caller-supplied `sampleData` is echoed as sent. Redacting a
         * caller's own input would make the response describe a payload
         * different from the one they asked about, for no gain — they already
         * hold it.
         *
         * EVALUATION uses the unscrubbed payload either way, so `matches`
         * stays truthful about the real bytes; only the echo is redacted. A
         * filter keyed on an `email` field therefore still reports the match
         * it would really produce.
         */
        const fellBack = sampleData === undefined;
        const data =
            sampleData ?? (recent[0]?.triggerPayloadJson as Record<string, unknown>) ?? {};
        const event = {
            event: rule.triggerEvent,
            tenantId: ctx.tenantId,
            entityType: 'DryRun',
            entityId: ruleId,
            actorUserId: ctx.userId,
            emittedAt: new Date(),
            data,
        };
        const matches = matchesFilter(
            event as never,
            (rule.triggerFilterJson as never) ?? null,
        );
        return {
            matches,
            sampleData: fellBack ? scrubPayload(data) : data,
            triggerEvent: rule.triggerEvent,
        };
    });
}

/**
 * Manual re-trigger of a rule. Validates the rule is ENABLED, replays the
 * most recent execution's payload (so a configured filter behaves as it did
 * originally) through the dispatcher as a `manual` fire targeting just this
 * rule. Returns the enqueued job's correlation handle.
 */
export async function reTriggerRule(ctx: RequestContext, ruleId: string) {
    assertCanExecuteAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.getById(db, ctx, ruleId);
        if (!rule) throw notFound('Automation rule not found');
        if (rule.status !== 'ENABLED') {
            throw badRequest('Only ENABLED rules can be re-triggered');
        }
        const recent = await AutomationExecutionRepository.listForRule(db, ctx, ruleId, 1);
        const data = (recent[0]?.triggerPayloadJson as Record<string, unknown>) ?? {};

        const stableKey = `manual-${Date.now()}-${Math.round(Math.random() * 1e9)}`;
        await enqueue('automation-event-dispatch', {
            tenantId: ctx.tenantId,
            targetRuleId: ruleId,
            triggeredBy: 'manual',
            event: {
                event: rule.triggerEvent,
                tenantId: ctx.tenantId,
                entityType: 'ManualReplay',
                entityId: ruleId,
                actorUserId: ctx.userId,
                emittedAt: new Date().toISOString(),
                stableKey,
                data,
            },
        });
        return { enqueued: true, ruleId, stableKey };
    });
}
