/**
 * Onboarding Automation Service
 *
 * Wires wizard step completions to real product actions. All actions are
 * idempotent — re-running a step never duplicates data.
 *
 * ONE action remains: `TEAM_SETUP` → starter tasks, created only if none
 * exist for onboarding.
 *
 * Three left with #3332, because the steps that triggered them left the
 * wizard's vocabulary:
 *
 *   · `FRAMEWORK_SELECTION` → `executeFrameworkInstall`, whose body had
 *     already been reduced to reporting every selection as `skipped`: the
 *     practice-template library it materialised went with the GRC teardown
 *     (#547), so it was an apology for doing nothing.
 *   · `CONTROL_BASELINE_INSTALL` → `executePracticeInstall`, which re-ran
 *     that one.
 *   · `ASSET_SETUP` → `executeAssetCreation`, which did real work (it created
 *     `Asset` rows by name, with an `ONBOARDING_ASSETS_CREATED` audit entry)
 *     and was unreachable: `StepContent` never had an arm for that step, so
 *     no wizard ever offered it, and the only way to trigger it was a
 *     hand-made API call. Its asset-name→type inference went with it; the
 *     keyword table is in git if an importer ever wants it.
 *
 * Nothing covered any of the three. `tests/unit/onboarding-automation.test.ts`
 * looked like their suite — 209 lines, 43 assertions — and imported nothing
 * from `src/`: it declared its own `inferAssetType` and its own 15-entry
 * ISO-27001/NIS2 risk catalogue and asserted those. It was deleted in the
 * same change, since what it tested was itself.
 */
import { RequestContext } from '../types';
import { runInTenantContext } from '@/lib/db-context';
import { logEvent } from '../events/audit';
import { OnboardingRepository } from '../repositories/OnboardingRepository';
import type { OnboardingStep } from '@/lib/schemas/onboarding';
import type { WorkItemType } from '@prisma/client';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type StepData = Record<string, any>;

// ─── Run Step Action ───

export interface StepActionResult {
    action: string;
    created: number;
    skipped: number;
    details: string;
}

/**
 * Executes the real product action for a completed onboarding step.
 * Called after step completion — all actions are idempotent.
 */
export async function runStepAction(
    ctx: RequestContext,
    // The UNION, not `string` — #3332. As `string` the arms below were not
    // type-checked at all, so an arm naming a step that had ceased to exist
    // was indistinguishable from one that fires, which is how three of them
    // outlived their steps.
    step: OnboardingStep,
    stepData: StepData,
    allData: StepData,
): Promise<StepActionResult | null> {
    switch (step) {
        case 'TEAM_SETUP':
            return executeTeamSetup(ctx, allData);
        default:
            // `COMPANY_PROFILE` has no automation; it only stores its own data.
            //
            // Three arms went with #3332 — `FRAMEWORK_SELECTION`,
            // `ASSET_SETUP` and `CONTROL_BASELINE_INSTALL`, steps a client can
            // no longer send. `executeFrameworkInstall` and
            // `executePracticeInstall` had already been reduced to reporting
            // every selection as `skipped`, because the template library they
            // materialised went with the GRC teardown (#547), so for two of
            // them the deletion removes a function whose whole body was an
            // apology for doing nothing.
            return null;
    }
}

// ─── Team Setup / Starter Tasks ───

async function executeTeamSetup(ctx: RequestContext, allData: StepData): Promise<StepActionResult> {
    let created = 0;
    let skipped = 0;

    const starterTasks = [
        { title: 'Review and assign practice owners', description: 'Go through the practice register and assign owners to each practice. This ensures accountability.', type: 'TASK' },
        { title: 'Schedule evidence collection cadence', description: 'Set up recurring evidence collection for key practices. Quarterly or monthly depending on practice frequency.', type: 'TASK' },
        { title: 'Complete risk assessment review', description: 'Review the generated risk register and validate risk ratings. Adjust likelihood and impact as needed.', type: 'TASK' },
        { title: 'Define incident response procedure', description: 'Document your incident response plan including detection, containment, eradication, and recovery steps.', type: 'TASK' },
        { title: 'Set up vendor due diligence process', description: 'Establish the process for evaluating and monitoring third-party vendors for compliance.', type: 'TASK' },
    ];

    await runInTenantContext(ctx, async (db) => {
        for (const task of starterTasks) {
            // Idempotent: check if task with this exact title already exists
            const existing = await db.task.findFirst({
                where: { tenantId: ctx.tenantId, title: task.title },
            });
            if (existing) {
                skipped++;
                continue;
            }

            await db.task.create({
                data: {
                    tenantId: ctx.tenantId,
                    title: task.title,
                    description: task.description,
                    type: task.type as WorkItemType,
                    status: 'OPEN',
                    createdByUserId: ctx.userId,
                    assigneeUserId: ctx.userId,
                },
            });
            created++;
        }

        if (created > 0) {
            await logEvent(db, ctx, {
                action: 'ONBOARDING_TASKS_CREATED',
                entityType: 'Task',
                entityId: ctx.tenantId,
                details: `Onboarding created ${created} starter tasks (${skipped} already existed)`,
                detailsJson: {
                    category: 'custom',
                    event: 'onboarding_tasks_created',
                    created,
                    skipped,
                },
                metadata: { created, skipped },
            });
        }
    });

    return { action: 'TEAM_SETUP', created, skipped, details: `${created} starter tasks created, ${skipped} already existed` };
}

// ─── Store automation results ───

export async function storeActionResult(ctx: RequestContext, step: string, result: StepActionResult) {
    await runInTenantContext(ctx, async (db) => {
        const existing = await OnboardingRepository.getByTenantId(db, ctx);
        if (!existing) return;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const currentData = (existing.stepData as Record<string, any>) || {};
        const actionResults = currentData._actionResults || {};
        actionResults[step] = result;

        // Store via saveStepData under the _actionResults key
        await OnboardingRepository.saveStepData(db, ctx, '_actionResults', actionResults);
    });
}
