/**
 * Automation rule usecases (Workflow Automation Epic 1).
 *
 * Thin orchestration over `AutomationRuleRepository`: assert the
 * automation-domain policy, run inside the tenant RLS context, call the
 * repo, emit an audit event on mutation. The HTTP routes under
 * `/api/t/[slug]/automation/rules` call these — never the repo directly.
 *
 * RBAC uses the automation module's own policies (`assertCanReadAutomation`
 * / `assertCanManageAutomation`) rather than new `PermissionSet` keys: the
 * domain already ships dedicated RBAC (read = any member, manage = ADMIN),
 * and `/automation/` is not a `PRIVILEGED_ROOTS` entry in the
 * api-permission-coverage guard, so the usecase-policy pattern is correct
 * here (same as practices/risks/evidence).
 */
import { RequestContext } from '../types';
import {
    AutomationRuleRepository,
    assertCanReadAutomation,
    assertCanManageAutomation,
    type AutomationRuleListFilters,
    type CreateAutomationRuleInput,
    type UpdateAutomationRuleInput,
} from '../automation';
import { logEvent } from '../events/audit';
import { notFound, badRequest } from '@/lib/errors/types';
import { runInTenantContext } from '@/lib/db-context';
import { sanitizePlainText } from '@/lib/security/sanitize';

/**
 * Pure cycle check (Epic 7): exploring the chain from `from`, would we ever
 * reach `ruleId` (loop back) or revisit a node (pre-existing cycle)?
 *
 * ## It follows BOTH edges since #3299
 *
 * A rule chain is a GRAPH, not a line: `nextRuleId` is the success edge and
 * `elseRuleId` the condition-fail one, and `rule-chain-dispatch` honours
 * both. This walked `nextRuleId` only, which was adequate while `elseRuleId`
 * was settable through nothing but the canvas — and #3299 makes it settable
 * through the API, so a loop can now be closed through the ELSE edge.
 *
 * `MAX_CHAIN_DEPTH` in the dispatcher is the backstop and it is a CAP, not a
 * refusal: the caller gets no 400, and the loop runs to the cap on every
 * single fire. A cap that bounds the damage is not the same as a rule that
 * cannot be saved.
 *
 * `edgesOf` returns every outgoing edge of a node. A DFS rather than the
 * previous linear walk, because with two edges the reachable set is a tree
 * and "the next one" is no longer a single answer.
 *
 * Exported for unit testing the algorithm.
 */
export function followChainHasCycle(
    ruleId: string,
    from: string,
    edgesOf: (id: string) => Array<string | null> | string | null,
    maxHops = 100,
): boolean {
    const out = (id: string): string[] => {
        const e = edgesOf(id);
        const list = Array.isArray(e) ? e : [e];
        return list.filter((x): x is string => typeof x === 'string' && x.length > 0);
    };

    const stack: string[] = [from];
    const seen = new Set<string>();
    let hops = 0;
    while (stack.length > 0 && hops < maxHops) {
        const cur = stack.pop() as string;
        if (cur === ruleId) return true;
        if (seen.has(cur)) return true;
        seen.add(cur);
        stack.push(...out(cur));
        hops++;
    }
    return false;
}

/** Optional free-text fields are sanitised before persistence. */
function sanitizeOptional(value: string | null | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return sanitizePlainText(value);
}

export async function listAutomationRules(
    ctx: RequestContext,
    filters: AutomationRuleListFilters = {},
) {
    assertCanReadAutomation(ctx);
    return runInTenantContext(ctx, (db) =>
        AutomationRuleRepository.list(db, ctx, filters),
    );
}

export async function getAutomationRule(ctx: RequestContext, id: string) {
    assertCanReadAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.getById(db, ctx, id);
        if (!rule) throw notFound('Automation rule not found');
        return rule;
    });
}

export async function createAutomationRule(
    ctx: RequestContext,
    input: CreateAutomationRuleInput,
) {
    assertCanManageAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.create(db, ctx, {
            ...input,
            name: sanitizePlainText(input.name),
            description: sanitizeOptional(input.description),
        });
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_CREATED',
            entityType: 'AutomationRule',
            entityId: rule.id,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'AutomationRule',
                operation: 'created',
                name: rule.name,
                triggerEvent: rule.triggerEvent,
                actionType: rule.actionType,
                status: rule.status,
            },
        });
        return rule;
    });
}

export async function updateAutomationRule(
    ctx: RequestContext,
    id: string,
    input: UpdateAutomationRuleInput,
) {
    assertCanManageAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        /*
         * Chain cycle guard (Epic 7), over BOTH edges since #3299.
         *
         * It walked `nextRuleId` alone, inline, with its own copy of the
         * traversal — adequate while `elseRuleId` was settable through
         * nothing but the process-map canvas. Forwarding that field from this
         * route makes a loop closable through the ELSE edge, and the
         * dispatcher's `MAX_CHAIN_DEPTH` is a CAP rather than a refusal: the
         * caller would get no 400 and the loop would run to the cap on every
         * fire.
         *
         * Through `followChainHasCycle` rather than a second inline walk, so
         * the algorithm has one implementation and the unit tests grade the
         * one the route uses — the #3359 lesson, a day old.
         *
         * The edges are READ ASYNCHRONOUSLY, which the pure helper cannot do,
         * so the reachable set is materialised first with one read per node
         * and the helper then runs over the cache. Bounded by the same 100
         * hops it always was.
         */
        const newEdges = [input.nextRuleId, input.elseRuleId].filter(
            (e): e is string => typeof e === 'string' && e.length > 0,
        );
        if (newEdges.length > 0) {
            const edgeCache = new Map<string, string[]>();
            const queue = [...newEdges];
            let reads = 0;
            while (queue.length > 0 && reads < 100) {
                const cur = queue.pop() as string;
                if (edgeCache.has(cur)) continue;
                const r = await AutomationRuleRepository.getById(db, ctx, cur);
                reads++;
                const edges = [r?.nextRuleId, r?.elseRuleId].filter(
                    (e): e is string => typeof e === 'string' && e.length > 0,
                );
                edgeCache.set(cur, edges);
                queue.push(...edges);
            }
            for (const start of newEdges) {
                if (followChainHasCycle(id, start, (n) => edgeCache.get(n) ?? [])) {
                    throw badRequest('Rule chain would create a cycle');
                }
            }
        }
        const rule = await AutomationRuleRepository.update(db, ctx, id, {
            ...input,
            ...(input.name !== undefined ? { name: sanitizePlainText(input.name) } : {}),
            ...(input.description !== undefined
                ? { description: sanitizeOptional(input.description) }
                : {}),
        });
        if (!rule) throw notFound('Automation rule not found');
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_UPDATED',
            entityType: 'AutomationRule',
            entityId: rule.id,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'AutomationRule',
                operation: 'updated',
                name: rule.name,
                status: rule.status,
            },
        });
        return rule;
    });
}

export async function toggleAutomationRule(
    ctx: RequestContext,
    id: string,
    status: 'ENABLED' | 'DISABLED',
) {
    assertCanManageAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rule = await AutomationRuleRepository.toggle(db, ctx, id, status);
        if (!rule) {
            throw notFound('Automation rule not found, or it has been archived');
        }
        await logEvent(db, ctx, {
            action: status === 'ENABLED' ? 'AUTOMATION_RULE_ENABLED' : 'AUTOMATION_RULE_DISABLED',
            entityType: 'AutomationRule',
            entityId: rule.id,
            detailsJson: {
                category: 'status_change',
                entityName: 'AutomationRule',
                toStatus: status,
                name: rule.name,
            },
        });
        return rule;
    });
}

export async function archiveAutomationRule(ctx: RequestContext, id: string) {
    assertCanManageAutomation(ctx);
    return runInTenantContext(ctx, async (db) => {
        /*
         * Guarded on the ARCHIVE's own answer — #3297.
         *
         * It read `getById` and guarded on that instead, and the two
         * repository methods disagree about soft-deleted rows: `getById`
         * filters `{ id, tenantId }` with no `deletedAt` clause, so an
         * already-archived rule is found and the 404 never fires, while
         * `archive` filters `{ id, tenantId, deletedAt: null }` and answers
         * null. Nothing checked the null, so `jsonResponse(null)` made a
         * repeat DELETE a **200 with a body of `null`** — the one status a
         * client will not have written an error path for, and every other
         * write on this surface answers the row.
         *
         * The audit row was worse. It was written unconditionally AFTER the
         * no-op, carrying `operation: 'archived'` and the rule's name, so the
         * hash chain was intact around a claim that was false. This repo
         * treats that as the serious half: P9.3 keeps three separate removal
         * columns precisely so a statement of reasons cannot say a moderator
         * looked when none did.
         *
         * `toggleAutomationRule` and `updateAutomationRule` directly above
         * both guard on the repository's answer. This one checked the wrong
         * read, and the message mirrors the toggle's, because the two states
         * it cannot tell apart are the same two.
         */
        const rule = await AutomationRuleRepository.archive(db, ctx, id);
        if (!rule) {
            throw notFound('Automation rule not found, or it has already been archived');
        }
        await logEvent(db, ctx, {
            action: 'AUTOMATION_RULE_ARCHIVED',
            entityType: 'AutomationRule',
            entityId: rule.id,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'AutomationRule',
                operation: 'archived',
                name: rule.name,
            },
        });
        return rule;
    });
}
